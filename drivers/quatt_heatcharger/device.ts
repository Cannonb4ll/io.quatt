import {CicStats} from "../../lib/quatt/cic-stats";
import {
    AllElectricDeviceSettings,
    AllElectricSettingsEvent,
    MAX_ENERGY_GAP_MS,
    QuattAllElectricDevice,
} from "../../lib/quatt/all-electric-device";
import {
    ChargeSessionSummary,
    ChargeSessionTracker,
    DEFAULT_CH_ELEMENT_POWER_W,
    DEFAULT_ELEMENT_POWER_W,
    DEFAULT_STANDBY_POWER_W,
    PressureSample,
    estimateHeatChargerPower,
    estimateHeatKwh,
    getAllElectricMode,
    getHeatBatteryLiters,
    numberSetting,
} from "../../lib/quatt/all-electric";

const MS_PER_MINUTE = 60 * 1000;

const DEFAULT_CHARGE_END_MINUTES = 3;

/** Pressure readings are kept this long, for the flow card "heating pressure drops below" */
const PRESSURE_HISTORY_MS = 5 * MS_PER_MINUTE;

/**
 * The flow card "heating pressure drops below" starts one minute after the pressure dropped below the chosen value.
 * So it can only start within this time after the pressure last dropped: one minute, plus room for slow polling.
 */
const PRESSURE_SETTLE_MS = 3 * MS_PER_MINUTE;

const HEAT_BATTERY_DRIVER_ID = 'quatt_heatbattery';
/** The settings of the HeatBattery device that the HeatCharger reads */
const HEAT_BATTERY_SIZE_SETTING = 'heatBatterySize';
const HEAT_BATTERY_ELEMENT_POWER_SETTING = 'elementPower';

interface HeatChargerOptions {
    chElementPowerW: number;
    standbyPowerW: number;
    endAfterMs: number;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toOptions(settings: AllElectricDeviceSettings): HeatChargerOptions {
    return {
        chElementPowerW: numberSetting(settings.chElementPower, DEFAULT_CH_ELEMENT_POWER_W),
        standbyPowerW: numberSetting(settings.standbyPower, DEFAULT_STANDBY_POWER_W),
        endAfterMs: Math.max(1, numberSetting(settings.chargeEndMinutes, DEFAULT_CHARGE_END_MINUTES)) * MS_PER_MINUTE,
    };
}

function round(value: number, decimals: number): number {
    const factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
}

/**
 * Quatt HeatCharger: the indoor unit of an All-Electric system, which charges the HeatBattery.
 *
 * Power is the compressor (reported by the CiC), plus the backup heater for central heating whenever the mode
 * uses it (an estimate, the CiC does not report it), plus an assumed standby power (the CiC reports 0 W at rest).
 * The element for hot water is not counted here but at the Quatt HeatBattery device.
 *
 * Charges are tracked in memory. After a restart of the app, a running charge counts from the restart.
 * The summary of a charge holds the measured compressor energy (without the standby assumption) and the
 * estimated energy of the element for hot water, with the element power from the settings of the HeatBattery.
 *
 * The summary also holds the increase of the heat that is stored in the HeatBattery, from just before the charge
 * to its end. It is estimated from the temperatures and the size of the HeatBattery, and it is not the heat that
 * the HeatCharger delivered: hot water that is used during the charge lowers it.
 * That size is a setting of the HeatBattery device of the same CiC.
 */
class QuattHeatChargerDevice extends QuattAllElectricDevice {
    private options = toOptions({});
    private tracker = new ChargeSessionTracker({
        elementPowerW: DEFAULT_ELEMENT_POWER_W,
        endAfterMs: this.options.endAfterMs,
        maxGapMs: MAX_ENERGY_GAP_MS,
    });

    private pressureHistory: PressureSample[] = [];
    private pressureDroppedAt: number | null = null;

    async onInit(): Promise<void> {
        this.applySettings(this.getSettings() as AllElectricDeviceSettings);
        await super.onInit();
    }

    async onSettings(event: AllElectricSettingsEvent): Promise<string | void> {
        this.applySettings(event.newSettings);
        return super.onSettings(event);
    }

    private applySettings(settings: AllElectricDeviceSettings): void {
        this.options = toOptions(settings);
        this.tracker.setOptions({endAfterMs: this.options.endAfterMs});
    }

    protected async handleStats(stats: CicStats, now: number): Promise<void> {
        const hc = stats.hc ?? null;
        const hb = stats.hb ?? null;
        const mode = numberOrNull(stats.qcAllE?.allESupervisoryControlMode);
        const info = getAllElectricMode(mode);
        const compressorPower = numberOrNull(hc?.electricalPower);
        const power = estimateHeatChargerPower(compressorPower, mode, this.options.chElementPowerW, this.options.standbyPowerW);
        const pressure = numberOrNull(hc?.heatingSystemPressure);
        const showerMinutes = numberOrNull(hb?.showerMinutes);

        await this.addEnergy(power.total, now);
        // Whole watts on the device; the energy meter counts with the exact power
        await Promise.all([
            this.setValue('measure_power', Math.round(power.total)),
            this.setValue('measure_heatcharger_power.compressor', Math.round(power.compressor)),
            this.setValue('measure_heatcharger_power.element_ch', Math.round(power.chElement)),
            this.setValue('measure_heatcharger_element_ch', info ? info.elementCh : null),
            this.setValue('measure_heatcharger_temperature_inlet', numberOrNull(hc?.chHeatExchangerInletTemperature)),
            this.setValue('measure_heatcharger_temperature_supply', numberOrNull(hc?.distributionSystemSupplyTemperature)),
            this.setValue('measure_heatcharger_pressure', pressure),
        ]);

        // The energy of the element for hot water in a charge uses the element power of the HeatBattery device
        this.tracker.setOptions({elementPowerW: this.getHeatBatteryElementPower()});
        const {started, showerMinutesStart, completed} = this.tracker.update({
            timestamp: now,
            mode,
            compressorPower,
            showerMinutes,
            topTemperature: numberOrNull(hb?.topTemperature),
            middleTemperature: numberOrNull(hb?.middleTemperature),
            bottomTemperature: numberOrNull(hb?.bottomTemperature),
        });
        if (started) {
            // The shower minutes just before the charge: the same value as "shower minutes at start" in the card
            // "charge finished". Flow tokens cannot be empty, so unknown is passed as 0.
            await this.homey.flow.getDeviceTriggerCard('heatcharger_charge_started').trigger(this, {
                mode: info ? info.title[this.getLanguage()] : String(mode),
                shower_minutes: showerMinutesStart ?? 0,
            }).catch(this.logError);
        }
        if (completed) {
            await this.onChargeCompleted(completed);
        }

        await this.runPressureTrigger(pressure, now);
    }

    /** The HeatBattery device of the same CiC, or null when it has not been added */
    private getHeatBattery(): ReturnType<QuattAllElectricDevice['getSiblingDevice']> {
        try {
            return this.getSiblingDevice(HEAT_BATTERY_DRIVER_ID);
        } catch (error) {
            this.log('Could not find the HeatBattery', error);
            return null;
        }
    }

    /** The volume of the HeatBattery of the same CiC in liters, or null when its size has not been set */
    private getHeatBatteryLiters(): number | null {
        try {
            const battery = this.getHeatBattery();
            return battery ? getHeatBatteryLiters(battery.getSetting(HEAT_BATTERY_SIZE_SETTING)) : null;
        } catch (error) {
            this.log('Could not read the size of the HeatBattery', error);
            return null;
        }
    }

    /** The power of the element for hot water: a setting of the HeatBattery device, or the default without that device */
    private getHeatBatteryElementPower(): number {
        try {
            const battery = this.getHeatBattery();
            return battery
                ? numberSetting(battery.getSetting(HEAT_BATTERY_ELEMENT_POWER_SETTING), DEFAULT_ELEMENT_POWER_W)
                : DEFAULT_ELEMENT_POWER_W;
        } catch (error) {
            this.log('Could not read the element power of the HeatBattery', error);
            return DEFAULT_ELEMENT_POWER_W;
        }
    }

    private async onChargeCompleted(summary: ChargeSessionSummary): Promise<void> {
        const heat = estimateHeatKwh(summary.averageTemperatureStart, summary.averageTemperatureEnd, this.getHeatBatteryLiters());
        const heatKwh = heat === null ? null : round(heat, 2);
        this.log('Charge finished', JSON.stringify({...summary, heatKwh}));
        // Flow tokens cannot be empty, so unknown values are passed as 0
        await this.homey.flow.getDeviceTriggerCard('heatcharger_charge_completed').trigger(this, {
            duration: Math.round(summary.durationMinutes),
            compressor_kwh: summary.compressorKwh,
            element_minutes: summary.elementMinutes,
            element_kwh: summary.elementKwh,
            total_kwh: summary.totalKwh,
            shower_minutes_start: summary.showerMinutesStart ?? 0,
            shower_minutes_end: summary.showerMinutesEnd ?? 0,
            modes: summary.modes.join(', '),
            heat_kwh: heatKwh ?? 0,
        }).catch(this.logError);
    }

    /**
     * Offer the pressure with the recent history to the flow card. The card starts a flow once,
     * when the pressure has stayed below the pressure of that flow for a minute (see the driver).
     */
    private async runPressureTrigger(pressure: number | null, now: number): Promise<void> {
        if (pressure === null) {
            return;
        }
        const last = this.pressureHistory[this.pressureHistory.length - 1];
        if (last && pressure < last.pressure) {
            this.pressureDroppedAt = now;
        }
        this.pressureHistory.push({timestamp: now, pressure});
        while (this.pressureHistory.length > 1 && now - this.pressureHistory[0].timestamp > PRESSURE_HISTORY_MS) {
            this.pressureHistory.shift();
        }
        if (this.pressureDroppedAt === null || now - this.pressureDroppedAt > PRESSURE_SETTLE_MS) {
            // No recent drop of the pressure: every flow that had to start has started already
            return;
        }
        await this.homey.flow.getDeviceTriggerCard('heatcharger_pressure_below').trigger(
            this,
            {pressure},
            {history: this.pressureHistory.slice()},
        ).catch(this.logError);
    }
}

module.exports = QuattHeatChargerDevice;
