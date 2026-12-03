import Homey from 'homey';
import {CicStats} from "./cic-stats";
import {CicStatsCache} from "./cic-cache";
import {integrateKwh, isAllElectric} from "./all-electric";
import {QuattLocator} from "./locator";

export type AllElectricDeviceSettings = Record<string, boolean | string | number | undefined | null>;

export interface AllElectricSettingsEvent {
    oldSettings: AllElectricDeviceSettings;
    newSettings: AllElectricDeviceSettings;
    changedKeys: string[];
}

export type CapabilityValue = string | number | boolean | null | undefined;

/** Drivers whose devices store the address of a CiC, used to follow a changed IP address */
const CIC_DRIVER_IDS = ['quatt_heatpump', 'quatt_heatbattery', 'quatt_heatcharger'];

const DEFAULT_INTERVAL_SECONDS = 10;
const MIN_INTERVAL_SECONDS = 2;
const MAX_INTERVAL_SECONDS = 60;

/** A reading may be this old when it is shared with another device of the same CiC */
const MAX_READING_AGE_MS = 1500;

/** The device becomes unavailable after this many failed polls in a row */
const FAILURES_BEFORE_UNAVAILABLE = 3;

/** Longest gap between two readings that is still counted as energy */
export const MAX_ENERGY_GAP_MS = 5 * 60 * 1000;

/** The network is scanned for a moved CiC at most once per this period */
const NETWORK_SCAN_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Base class for the All-Electric devices (HeatBattery and HeatCharger).
 *
 * Polls the local CiC feed, shares each reading with the other devices of the same CiC,
 * handles availability and finds the CiC again when its IP address changes.
 */
export abstract class QuattAllElectricDevice extends Homey.Device {
    /** Network scans in progress per CiC hostname, shared by the devices of that CiC */
    private static networkScans = new Map<string, Promise<string | null>>();

    private address = '';
    private pollTimer: NodeJS.Timeout | null = null;
    private alignTimer: NodeJS.Timeout | null = null;
    private polling = false;
    private failures = 0;
    private lastNetworkScan = 0;
    private lastPower: number | null = null;
    private lastPowerAt = 0;

    /** Bound variant of this.error, safe to pass as a callback */
    protected readonly logError = (...args: unknown[]): void => this.error(...args);

    /** Handle a fresh All-Electric reading. `now` is the time of the reading in ms since epoch. */
    protected abstract handleStats(stats: CicStats, now: number): Promise<void>;

    async onInit(): Promise<void> {
        await this.addMissingCapabilities();
        await this.startMeterAtZero();
        this.startPolling(this.getSettings() as AllElectricDeviceSettings);
    }

    async onUninit(): Promise<void> {
        this.stopPolling();
    }

    onDeleted(): void {
        this.stopPolling();
    }

    async onSettings({newSettings, changedKeys}: AllElectricSettingsEvent): Promise<string | void> {
        if (changedKeys.includes('updateInterval') || changedKeys.includes('ipAddress')) {
            // getSettings() still returns the old values here, so pass the new ones
            this.startPolling(newSettings);
        }
    }

    protected getLanguage(): 'nl' | 'en' {
        return this.homey.i18n.getLanguage() === 'nl' ? 'nl' : 'en';
    }

    /** Set a capability, only when the device has it and the value changed */
    protected async setValue(capability: string, value: CapabilityValue): Promise<void> {
        if (value === undefined || !this.hasCapability(capability)) {
            return;
        }
        const newValue = typeof value === 'number' && !Number.isFinite(value) ? null : value;
        if (this.getCapabilityValue(capability) === newValue) {
            return;
        }
        await this.setCapabilityValue(capability, newValue)
            .catch((error) => this.error(`Could not set ${capability}`, error));
    }

    /** A new device shows 0 kWh instead of an empty value until the first energy has been counted */
    private async startMeterAtZero(): Promise<void> {
        if (this.hasCapability('meter_power') && typeof this.getCapabilityValue('meter_power') !== 'number') {
            await this.setCapabilityValue('meter_power', 0)
                .catch((error) => this.error('Could not set meter_power', error));
        }
    }

    /** Add the energy since the previous reading to meter_power (trapezoid rule, long gaps are skipped) */
    protected async addEnergy(powerW: number, now: number): Promise<void> {
        if (this.lastPower !== null) {
            const kwh = integrateKwh(this.lastPower, this.lastPowerAt, powerW, now, MAX_ENERGY_GAP_MS);
            if (kwh > 0) {
                const current: unknown = this.getCapabilityValue('meter_power');
                const total = typeof current === 'number' && Number.isFinite(current) ? current : 0;
                await this.setValue('meter_power', total + kwh);
            }
        }
        this.lastPower = powerW;
        this.lastPowerAt = now;
    }

    private get appVersion(): string {
        return String((this.homey.manifest as { version: string }).version);
    }

    /** The hostname of the CiC, for example CIC-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx */
    private get hostname(): string {
        return String((this.getData() as { id: string }).id);
    }

    /**
     * The device of another All-Electric driver that belongs to the same CiC,
     * or null when it has not been added (or that driver has not been initialized yet).
     */
    protected getSiblingDevice(driverId: string): Homey.Device | null {
        let devices: Homey.Device[];
        try {
            devices = this.homey.drivers.getDriver(driverId).getDevices();
        } catch (error) {
            return null;
        }
        const hostname = this.hostname;
        return devices.find((device) => device !== this && (device.getData() as { id?: string }).id === hostname) ?? null;
    }

    /** Add capabilities that were introduced after this device was paired */
    private async addMissingCapabilities(): Promise<void> {
        const manifest = this.driver.manifest as { capabilities?: string[] };
        for (const capability of manifest.capabilities ?? []) {
            if (!this.hasCapability(capability)) {
                this.log(`Adding new capability ${capability}`);
                await this.addCapability(capability).catch(this.logError);
            }
        }
    }

    private startPolling(settings: AllElectricDeviceSettings): void {
        this.stopPolling();

        const override = String(settings.ipAddress ?? '').trim();
        this.address = override || String(this.getStoreValue('address') ?? '');

        const requested = Number(settings.updateInterval) || DEFAULT_INTERVAL_SECONDS;
        const seconds = Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, requested));
        const intervalMs = seconds * 1000;

        this.log(`Polling CiC at ${this.address} every ${seconds} s`);
        this.poll().catch(this.logError);

        // Poll on whole multiples of the interval, so the HeatBattery and the HeatCharger
        // ask the CiC at the same moment and share one request (see CicStatsCache)
        const delay = intervalMs - (Date.now() % intervalMs);
        this.alignTimer = this.homey.setTimeout(() => {
            this.alignTimer = null;
            this.poll().catch(this.logError);
            this.pollTimer = this.homey.setInterval(() => {
                this.poll().catch(this.logError);
            }, intervalMs);
        }, delay);
    }

    private stopPolling(): void {
        if (this.alignTimer) {
            this.homey.clearTimeout(this.alignTimer);
            this.alignTimer = null;
        }
        if (this.pollTimer) {
            this.homey.clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    private async poll(): Promise<void> {
        if (this.polling) {
            return;
        }
        this.polling = true;
        try {
            const address = this.address;
            let stats: CicStats;
            try {
                stats = await this.readCic(address);
            } catch (error) {
                await this.onPollFailed(address, error);
                return;
            }

            this.failures = 0;
            if (!this.getAvailable()) {
                await this.setAvailable().catch(this.logError);
            }
            // An error while processing is not a connection problem, so it does not count as a failed poll
            await this.handleStats(stats, Date.now())
                .catch((error) => this.error('Could not process the CiC data', error));
        } finally {
            this.polling = false;
        }
    }

    private async readCic(address: string): Promise<CicStats> {
        const stats = await CicStatsCache.get(this.appVersion, address, MAX_READING_AGE_MS);
        if (!isAllElectric(stats)) {
            throw new Error('The CiC reports no All-Electric data');
        }
        return stats;
    }

    private async onPollFailed(address: string, error: unknown): Promise<void> {
        this.failures++;
        this.log(`Poll of ${address} failed (${this.failures}x)`, error);
        if (this.failures < FAILURES_BEFORE_UNAVAILABLE) {
            return;
        }

        // The CiC may have a new IP address. Never search when the user entered an address.
        const mayMove = !String(this.getSetting('ipAddress') ?? '').trim();
        if (mayMove && await this.followSibling(address)) {
            return;
        }
        if (this.failures === FAILURES_BEFORE_UNAVAILABLE) {
            await this.setUnavailable(this.homey.__('error.unableToConnectToDevice')).catch(this.logError);
        }
        if (mayMove) {
            await this.followNetworkScan(address);
        }
    }

    /** Continue at the address that another device of the same CiC uses (for example the Quatt device) */
    private async followSibling(currentAddress: string): Promise<boolean> {
        const hostname = this.hostname;
        for (const address of this.getSiblingAddresses(hostname)) {
            if (address !== currentAddress && await this.isCicAt(address, hostname)) {
                await this.moveToAddress(currentAddress, address);
                return true;
            }
        }
        return false;
    }

    /** Scan the network for the CiC, at most once per NETWORK_SCAN_INTERVAL_MS, and continue where it is found */
    private async followNetworkScan(currentAddress: string): Promise<void> {
        if (Date.now() - this.lastNetworkScan < NETWORK_SCAN_INTERVAL_MS) {
            return;
        }
        this.lastNetworkScan = Date.now();
        try {
            const address = await this.scanNetwork(this.hostname);
            if (address && address !== currentAddress) {
                await this.moveToAddress(currentAddress, address);
            }
        } catch (error) {
            this.log('Network scan for the CiC failed', error);
        }
    }

    private getSiblingAddresses(hostname: string): string[] {
        const addresses = new Set<string>();
        for (const driverId of CIC_DRIVER_IDS) {
            let devices: Homey.Device[];
            try {
                devices = this.homey.drivers.getDriver(driverId).getDevices();
            } catch (error) {
                // This driver has not been initialized (yet)
                continue;
            }
            for (const device of devices) {
                const data = device.getData() as { id?: string; hostname?: string };
                const address = String(device.getStoreValue('address') ?? '');
                if (device !== this && (data.hostname || data.id) === hostname && address) {
                    addresses.add(address);
                }
            }
        }
        return [...addresses];
    }

    private async isCicAt(address: string, hostname: string): Promise<boolean> {
        try {
            const stats = await CicStatsCache.get(this.appVersion, address, MAX_READING_AGE_MS);
            return stats?.system?.hostName === hostname;
        } catch (error) {
            return false;
        }
    }

    /** Scan the local network for the CiC. Devices of the same CiC share one scan. */
    private scanNetwork(hostname: string): Promise<string | null> {
        const running = QuattAllElectricDevice.networkScans.get(hostname);
        if (running) {
            return running;
        }
        const scan = (async () => {
            const homeyAddress = await this.homey.cloud.getLocalAddress();
            const locator = new QuattLocator((...args: unknown[]) => this.log(...args), this.appVersion);
            const found = await locator.findQuattByHostname(homeyAddress, hostname);
            return found?.ip ?? null;
        })().finally(() => {
            QuattAllElectricDevice.networkScans.delete(hostname);
        });
        QuattAllElectricDevice.networkScans.set(hostname, scan);
        return scan;
    }

    /** Remember the new address of the CiC. The next poll reads it there. */
    private async moveToAddress(oldAddress: string, newAddress: string): Promise<void> {
        this.log(`CiC found at ${newAddress} (was ${oldAddress})`);
        CicStatsCache.forget(oldAddress);
        await this.setStoreValue('address', newAddress);
        this.address = newAddress;
    }
}
