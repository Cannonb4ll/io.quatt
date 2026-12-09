import Homey from 'homey';
import {QuattChill, QuattRemoteApiClient} from '../../lib/quatt';
import {QuattCredentialsRejectedError, QuattNotPairedError} from '../../lib/quatt/errors';
import {OutageTracker} from '../../lib/quatt/outage-tracker';

interface QuattChillDeviceSettings {
    updateInterval: number;
}

/**
 * One sample in the rolling room temperature history that feeds the widget
 * sparkline. Samples are recorded from the regular status polls in 5-minute
 * buckets and pruned after 24 hours.
 */
interface ChillHistoryPoint {
    /** Unix epoch in milliseconds at which the temperature was measured. */
    timestamp: number;
    /** Measured room temperature in °C, rounded to one decimal. */
    temperature: number;
}

/**
 * The methods of QuattChillDriver that devices use. The driver owns one remote
 * API client and one chills cache per CiC; devices delegate their data fetching
 * to it. (The driver class itself is not importable as a type because it is
 * exposed via module.exports.)
 */
interface ChillDriver {
    getRemoteApiClient(cicId: string): QuattRemoteApiClient;
    getChills(cicId: string, options?: {allowCached?: boolean}): Promise<QuattChill[]>;
}

class QuattChillDevice extends Homey.Device {
    private static readonly HISTORY_BUCKET_MS = 5 * 60 * 1000;
    private static readonly HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
    /**
     * quatt_chill comes before quatt_heatpump in app.json, so right after the app starts the CiC
     * that holds the credentials may not be initialised yet. Missing credentials only make the
     * Chill unavailable once this has passed.
     */
    private static readonly STARTUP_GRACE_MS = 2 * 60 * 1000;
    private initializedAt = Date.now();

    private remoteClient: QuattRemoteApiClient | null = null;
    private remoteCicId: string | null = null;

    // A single failed call to the Quatt cloud is common and clears on the next poll, so the
    // Chill only becomes unavailable once polls keep failing for a few minutes.
    private readonly outage = new OutageTracker();

    // Quatt's cloud briefly reports WARNING_DISCONNECTED now and then while the Chill is fine
    // (it shows as connected in the Quatt app). Only raise the connection alarm once that status
    // has lasted a few minutes; clear it as soon as the Chill reports anything else.
    private readonly disconnected = new OutageTracker(2, 3 * 60 * 1000);

    private get chillDriver(): ChillDriver {
        return this.driver as unknown as ChillDriver;
    }
    private onPollInterval: NodeJS.Timer | null = null;
    private chillUuid: string | null = null;
    private chillStatusChangedTrigger: any = null;
    private chillErrorDetectedTrigger: any = null;
    private chillTankFullDetectedTrigger: any = null;

    async onInit() {
        this.log('Initialization device: Quatt Chill');

        this.initializedAt = Date.now();
        this.chillUuid = this.getStoreValue('chillUuid') as string | null;
        this.remoteCicId = (this.getStoreValue('remoteCicId') as string | undefined) ?? null;

        if (!this.chillUuid || !this.remoteCicId) {
            await this.setUnavailable(this.homey.__('device.chill.notLinked')).catch(this.error);
            return;
        }

        // Credentials are read from the CiC on every request rather than at startup, so polling
        // starts even if the CiC is missing credentials now: once a Repair on the CiC stores
        // them, the next poll makes this Chill available again without an app restart.
        this.remoteClient = this.chillDriver.getRemoteApiClient(this.remoteCicId);

        await this.migrateCapabilities();
        await this.registerCapabilityListeners();
        await this.registerFlowActions();
        await this.updateChillCapabilities({allowCached: true});

        const settings = this.getSettings() as QuattChillDeviceSettings;
        const updateInterval = typeof settings.updateInterval === 'number' ? settings.updateInterval : 30;
        this.setCapabilityValuesInterval(updateInterval);
    }

    async onDeleted() {
        if (this.onPollInterval) {
            this.homey.clearInterval(this.onPollInterval);
            this.onPollInterval = null;
        }
    }

    // @ts-ignore typing is different in the SDK types
    async onSettings({oldSettings, newSettings, changedKeys}: {
        oldSettings: QuattChillDeviceSettings;
        newSettings: QuattChillDeviceSettings;
        changedKeys: string[];
    }) {
        if (changedKeys.includes('updateInterval') && newSettings.updateInterval !== oldSettings.updateInterval) {
            this.setCapabilityValuesInterval(newSettings.updateInterval);
        }
    }

    private async migrateCapabilities() {
        const requiredCapabilities = ['measure_temperature', 'target_temperature', 'chill_water_tank_status', 'alarm_chill_disconnected', 'measure_chill_update_state'];
        for (const capability of requiredCapabilities) {
            if (!this.hasCapability(capability)) {
                await this.addCapability(capability).catch(this.error);
            }
        }

        // Oude beta capabilities netjes weghalen zodra de standaard Homey capabilities aanwezig zijn.
        const oldCapabilities = [
            'measure_chill_ambient_temperature',
            'target_temperature.chill_cooling',
            'target_temperature.chill_heating',
            'measure_chill_fan_mode',
            'measure_power',
            'alarm_chill_tank_full',
            'alarm_chill_tank_missing',
        ];
        for (const capability of oldCapabilities) {
            if (this.hasCapability(capability)) {
                await this.removeCapability(capability).catch(this.error);
            }
        }
    }

    private setCapabilityValuesInterval(updateIntervalSeconds: number) {
        if (this.onPollInterval) {
            this.homey.clearInterval(this.onPollInterval);
        }

        this.onPollInterval = this.homey.setInterval(async () => {
            await this.updateChillCapabilities({allowCached: true});
        }, updateIntervalSeconds * 1000);
    }

    private async registerCapabilityListeners() {
        this.registerCapabilityListener('onoff', async (value) => {
            await this.sendChillAction({type: 'SET_ON_OFF', on: Boolean(value)}, 'Unable to switch Quatt Chill');
            await this.updateChillCapabilities();
        });

        this.registerCapabilityListener('target_temperature', async (value) => {
            const mode = String(this.getCapabilityValue('chill_mode') || 'COOLING');
            if (mode === 'HEATING') {
                await this.sendChillAction({
                    type: 'SET_HEATING_TARGET_TEMPERATURE',
                    heatingTargetTemperature: Number(value)
                }, 'Unable to set Chill heating target');
            } else {
                await this.sendChillAction({
                    type: 'SET_COOLING_TARGET_TEMPERATURE',
                    coolingTargetTemperature: Number(value)
                }, 'Unable to set Chill cooling target');
            }
            await this.updateChillCapabilities();
        });

        this.registerCapabilityListener('chill_fan_mode', async (value) => {
            await this.sendChillAction({type: 'SET_FAN_MODE', fanMode: this.normalizeFanModeForApi(String(value))}, 'Unable to set Chill fan mode');
            await this.updateChillCapabilities();
        });

        this.registerCapabilityListener('chill_mode', async (value) => {
            await this.sendChillAction({type: 'SET_MODE', mode: this.normalizeModeForApi(String(value))}, 'Unable to set Chill mode');
            await this.updateChillCapabilities();
        });
    }

    private async registerFlowActions() {
        this.chillStatusChangedTrigger = this.getOptionalDeviceTriggerCard('chill_status_changed');
        this.chillErrorDetectedTrigger = this.getOptionalDeviceTriggerCard('chill_error_detected');
        this.chillTankFullDetectedTrigger = this.getOptionalDeviceTriggerCard('chill_tank_full_detected');

        this.registerFlowAction('set_chill_fan_mode', async (args: any) => {
            const device = args.device as QuattChillDevice | undefined;
            await (device || this).setFanMode(String(args.fanMode));
            return true;
        });

        this.registerFlowAction('set_chill_mode', async (args: any) => {
            const device = args.device as QuattChillDevice | undefined;
            await (device || this).setMode(String(args.mode));
            return true;
        });

        this.registerFlowAction('set_chill_target_temperature', async (args: any) => {
            const device = args.device as QuattChillDevice | undefined;
            await (device || this).setTargetTemperature(Number(args.temperature));
            return true;
        });
    }

    private getOptionalDeviceTriggerCard(cardId: string): any {
        try {
            return this.homey.flow.getDeviceTriggerCard(cardId);
        } catch (error) {
            this.log(`Flow trigger ${cardId} is not available, skipping registration`, error);
            return null;
        }
    }

    private registerFlowAction(cardId: string, listener: any) {
        try {
            this.homey.flow.getActionCard(cardId).registerRunListener(listener);
        } catch (error) {
            this.log(`Flow card ${cardId} is not available, skipping registration`, error);
        }
    }

    private async setFanMode(fanMode: string) {
        await this.sendChillAction({type: 'SET_FAN_MODE', fanMode: this.normalizeFanModeForApi(fanMode)}, 'Unable to set Chill fan mode');
        await this.updateChillCapabilities();
    }

    private async setMode(mode: string) {
        await this.sendChillAction({type: 'SET_MODE', mode: this.normalizeModeForApi(mode)}, 'Unable to set Chill mode');
        await this.updateChillCapabilities();
    }

    private async setTargetTemperature(temperature: number) {
        const mode = String(this.getCapabilityValue('chill_mode') || 'COOLING');
        if (mode === 'HEATING') {
            await this.sendChillAction({type: 'SET_HEATING_TARGET_TEMPERATURE', heatingTargetTemperature: temperature}, 'Unable to set Chill heating target');
        } else {
            await this.sendChillAction({type: 'SET_COOLING_TARGET_TEMPERATURE', coolingTargetTemperature: temperature}, 'Unable to set Chill cooling target');
        }
        await this.updateChillCapabilities();
    }

    private async sendChillAction(action: Parameters<QuattRemoteApiClient['updateChillAction']>[1], errorMessage: string) {
        if (!this.remoteClient || !this.chillUuid) {
            throw new Error('Quatt Chill is not available');
        }

        const ok = await this.remoteClient.updateChillAction(this.chillUuid, action);
        if (!ok) {
            throw new Error(errorMessage);
        }
    }

    // Fetches via the driver's per-installation cache: interval polls of
    // multiple Chill devices coalesce into one API call, while direct commands
    // (allowCached omitted) always fetch fresh data.
    private async updateChillCapabilities(options: {allowCached?: boolean} = {}) {
        if (!this.remoteClient || !this.chillUuid || !this.remoteCicId) return;

        try {
            const chills = await this.chillDriver.getChills(this.remoteCicId, options);
            const currentChill = chills.find((chill) => chill.uuid === this.chillUuid);

            if (!currentChill) {
                await this.handleUpdateFailure(this.homey.__('device.chill.notFound'));
                return;
            }

            const mode = String(currentChill.mode || this.getCapabilityValue('chill_mode') || 'COOLING');
            const targetTemperature = mode === 'HEATING'
                ? currentChill.heatingTargetTemperature
                : currentChill.coolingTargetTemperature;

            const normalizedStatus = String(currentChill.status || '').toUpperCase();
            const persistentlyDisconnected = this.isPersistentlyDisconnected(normalizedStatus);
            // A short WARNING_DISCONNECTED is noise, like for the alarm: the status flow cards
            // only see it once it has lasted, so a one-poll hiccup triggers nothing.
            const isDisconnectHiccup = normalizedStatus === 'WARNING_DISCONNECTED' && !persistentlyDisconnected;

            await this.applyTargetTemperatureRange(currentChill);
            await this.recordTemperatureHistory(currentChill.ambientTemperature);

            await Promise.all([
                this.safeSetCapabilityValue('measure_temperature', currentChill.ambientTemperature),
                this.safeSetCapabilityValue('target_temperature', targetTemperature),
                this.safeSetCapabilityValue('measure_chill_status', currentChill.status),
                this.safeSetCapabilityValue('measure_chill_mode', currentChill.mode),
                this.safeSetCapabilityValue('chill_mode', currentChill.mode),
                this.safeSetCapabilityValue('chill_fan_mode', this.normalizeFanModeForCapability(currentChill.fanMode)),
                this.safeSetCapabilityValue('onoff', this.getChillIsOn(currentChill)),
                this.safeSetCapabilityValue('chill_water_tank_status', this.getWaterTankStatus(normalizedStatus)),
                this.safeSetCapabilityValue('alarm_chill_disconnected', persistentlyDisconnected),
                this.safeSetCapabilityValue('measure_chill_update_state', currentChill.updateState),
            ]);

            if (!isDisconnectHiccup) {
                await this.triggerChillStatusChanged(currentChill.status);
            }
            this.outage.recordSuccess();
            if (!this.getAvailable()) {
                await this.setAvailable();
            }
        } catch (error) {
            if (error instanceof QuattNotPairedError && Date.now() - this.initializedAt < QuattChillDevice.STARTUP_GRACE_MS) {
                this.log('No remote credentials yet, waiting for the Quatt CiC to initialise');
                return;
            }
            this.log('Unable to update Chill capabilities:', error);

            // Without credentials only a Repair on the CiC helps, so waiting is pointless: show it now.
            if (error instanceof QuattNotPairedError) {
                await this.setUnavailable(this.homey.__('device.chill.cicNotPaired')).catch(this.error);
                return;
            }
            // Rejected credentials can also show up for a moment while a Repair is storing new
            // ones, so they go through the outage tracker like any other failure, with the
            // message that tells the user to run Repair once it lasts.
            if (error instanceof QuattCredentialsRejectedError) {
                await this.handleUpdateFailure(this.homey.__('device.chill.credentialsRejected'));
                return;
            }

            await this.handleUpdateFailure(error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * A poll failed for a reason that may well be temporary. Keep the last known values and
     * only mark the Chill unavailable once the failures have lasted a few minutes.
     */
    private async handleUpdateFailure(message: string) {
        if (!this.outage.recordFailure()) {
            this.log(`Quatt Chill update failed (${this.outage.failures} in a row), keeping the last known values: ${message}`);
            return;
        }

        if (this.getAvailable()) {
            this.log(`Quatt Chill updates keep failing (${this.outage.failures} in a row), marking unavailable`);
        }
        await this.setUnavailable(message).catch(this.error);
    }

    private async applyTargetTemperatureRange(chill: QuattChill): Promise<void> {
        const min = typeof chill.minTargetTemperature === 'number' ? chill.minTargetTemperature : undefined;
        const max = typeof chill.maxTargetTemperature === 'number' ? chill.maxTargetTemperature : undefined;
        if (min === undefined || max === undefined || min >= max) return;

        try {
            const options = this.getCapabilityOptions('target_temperature') || {};
            if (options.min === min && options.max === max) return;

            await this.setCapabilityOptions('target_temperature', {...options, min, max});
            this.log(`Updated target temperature range to ${min}-${max}`);
        } catch (error) {
            this.log('Unable to update target temperature range:', error);
        }
    }

    // Keep a compact rolling room temperature history (5-minute buckets, max 24h)
    // in the device store, so the widget can render a sparkline. Homey Insights
    // capability logs are not readable from the app SDK without the heavy
    // homey:manager:api permission.
    private async recordTemperatureHistory(value: unknown): Promise<void> {
        if (typeof value !== 'number' || Number.isNaN(value)) return;

        try {
            const now = Date.now();
            const stored = this.getStoreValue('tempHistory');
            const history = Array.isArray(stored)
                ? stored.map(QuattChillDevice.normalizeHistoryPoint).filter((point): point is ChillHistoryPoint => point !== null)
                : [];
            const last = history[history.length - 1];

            if (last && now - last.timestamp < QuattChillDevice.HISTORY_BUCKET_MS) return;

            const pruned = history.filter((point) => now - point.timestamp <= QuattChillDevice.HISTORY_MAX_AGE_MS);
            pruned.push({timestamp: now, temperature: Math.round(value * 10) / 10});
            await this.setStoreValue('tempHistory', pruned);
        } catch (error) {
            this.log('Unable to record temperature history:', error);
        }
    }

    // Accepts both the current {timestamp, temperature} shape and the legacy
    // {t, v} shape from earlier beta builds, so existing history survives.
    private static normalizeHistoryPoint(point: unknown): ChillHistoryPoint | null {
        if (!point || typeof point !== 'object') return null;
        const record = point as {timestamp?: unknown; temperature?: unknown; t?: unknown; v?: unknown};
        const timestamp = typeof record.timestamp === 'number' ? record.timestamp : record.t;
        const temperature = typeof record.temperature === 'number' ? record.temperature : record.v;
        if (typeof timestamp !== 'number' || typeof temperature !== 'number') return null;
        return {timestamp, temperature};
    }

    private getChillIsOn(chill: QuattChill): boolean {
        if (typeof chill?.isOn === 'boolean') return chill.isOn;
        return Boolean(chill?.isOn?.value);
    }


    private isPersistentlyDisconnected(status: string): boolean {
        if (status !== 'WARNING_DISCONNECTED') {
            this.disconnected.recordSuccess();
            return false;
        }

        const persistent = this.disconnected.recordFailure();
        if (!persistent) {
            this.log(`Quatt reports the Chill as disconnected (${this.disconnected.failures} poll(s) in a row), waiting before raising the alarm`);
        }
        return persistent;
    }

    private getWaterTankStatus(status: string): string {
        if (status === 'WARNING_TANK_FULL') return 'FULL';
        if (status === 'WARNING_TANK_MISSING') return 'MISSING';
        return 'OK';
    }

    private normalizeFanModeForCapability(fanMode: unknown): string | undefined {
        if (fanMode === undefined || fanMode === null) return undefined;
        const value = String(fanMode).toUpperCase();
        if (value === 'NORMAL') return 'MEDIUM';
        return value;
    }

    private normalizeModeForApi(mode: string): string {
        const value = String(mode || '').toUpperCase();
        if (value.includes('HEAT') || value.includes('VERWARM')) return 'HEATING';
        if (value.includes('COOL') || value.includes('KOEL')) return 'COOLING';
        return value;
    }

    private normalizeFanModeForApi(fanMode: string): string {
        const value = fanMode.toUpperCase();
        if (value === 'MEDIUM') return 'NORMAL';
        return value;
    }


    private async triggerChillStatusChanged(status: unknown): Promise<void> {
        const currentStatus = status === undefined || status === null ? '' : String(status);
        const previousStatus = this.getStoreValue('lastChillStatus') || '';
        if (currentStatus === previousStatus) return;

        await this.setStoreValue('lastChillStatus', currentStatus).catch(this.error);
        const tokens = { status: currentStatus, previous_status: previousStatus };
        await this.triggerOptionalDeviceCard(this.chillStatusChangedTrigger, 'chill_status_changed', tokens);

        const normalizedStatus = currentStatus.toUpperCase();
        if (this.isChillErrorStatus(normalizedStatus)) {
            await this.triggerOptionalDeviceCard(this.chillErrorDetectedTrigger, 'chill_error_detected', tokens);
        }
        if (this.isChillTankFullStatus(normalizedStatus)) {
            await this.triggerOptionalDeviceCard(this.chillTankFullDetectedTrigger, 'chill_tank_full_detected', tokens);
        }
    }

    private isChillErrorStatus(status: string): boolean {
        return status === 'ERROR'
            || status.includes('FAULT')
            || status.includes('ALARM')
            || status === 'WARNING_DISCONNECTED'
            || status === 'WARNING_TANK_MISSING';
    }

    private isChillTankFullStatus(status: string): boolean {
        return (status.includes('TANK') && status.includes('FULL')) || status.includes('WATER_TANK_FULL') || status.includes('RESERVOIR_FULL') || status.includes('CONDENSATE_FULL');
    }

    private async triggerOptionalDeviceCard(card: any, cardId: string, tokens: { status: string; previous_status: string }): Promise<void> {
        if (!card) return;
        try {
            await card.trigger(this, tokens, {});
        } catch (error) {
            this.log(`Failed to trigger ${cardId}:`, error);
        }
    }

    private async safeSetCapabilityValue(capabilityId: string, value: unknown): Promise<void> {
        if (!this.hasCapability(capabilityId) || value === undefined || value === null) return;

        try {
            await this.setCapabilityValue(capabilityId, value as never);
        } catch (error) {
            this.log(`Failed to set capability ${capabilityId}:`, error);
        }
    }
}

module.exports = QuattChillDevice;
