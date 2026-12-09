import {CicStats} from "../../lib/quatt/cic-stats";
import {
    AllElectricDeviceSettings,
    AllElectricSettingsEvent,
    QuattAllElectricDevice,
} from "../../lib/quatt/all-electric-device";
import {
    DEFAULT_ELEMENT_POWER_W,
    estimateHeatBatteryElementPower,
    getAllElectricMode,
    numberSetting,
} from "../../lib/quatt/all-electric";

const MS_PER_MINUTE = 60 * 1000;

/** The flow card "element on for ... minutes" accepts at most this many minutes, so later minutes are not reported */
const MAX_ELEMENT_MINUTES_REPORTED = 240;

interface HeatBatteryState {
    mode: number | null;
    showerMinutes: number | null;
    antilegionella: boolean | null;
    discharging: boolean | null;
    element: boolean | null;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

/**
 * Quatt HeatBattery: temperatures, shower minutes and the mode of an All-Electric system,
 * and the electricity of its backup element for hot water.
 *
 * The CiC does not report the element. Its power is an estimate: the configured element power
 * whenever the mode uses the element for hot water (modes 3, 4 and 5), otherwise 0 W.
 */
class QuattHeatBatteryDevice extends QuattAllElectricDevice {
    /** The last known values, to detect changes for the flow triggers */
    private previous: HeatBatteryState = {mode: null, showerMinutes: null, antilegionella: null, discharging: null, element: null};

    private elementPowerW = DEFAULT_ELEMENT_POWER_W;
    private elementOnSince: number | null = null;
    private elementMinutesReported = 0;

    async onInit(): Promise<void> {
        this.applySettings(this.getSettings() as AllElectricDeviceSettings);
        await super.onInit();
    }

    async onSettings(event: AllElectricSettingsEvent): Promise<string | void> {
        this.applySettings(event.newSettings);
        return super.onSettings(event);
    }

    private applySettings(settings: AllElectricDeviceSettings): void {
        this.elementPowerW = numberSetting(settings.elementPower, DEFAULT_ELEMENT_POWER_W);
    }

    protected async handleStats(stats: CicStats, now: number): Promise<void> {
        const hb = stats.hb ?? null;
        const mode = numberOrNull(stats.qcAllE?.allESupervisoryControlMode);
        const info = getAllElectricMode(mode);
        const current: HeatBatteryState = {
            mode,
            showerMinutes: numberOrNull(hb?.showerMinutes),
            antilegionella: booleanOrNull(stats.qcAllE?.isAntilegionellaActive),
            discharging: info ? info.discharging : null,
            element: info ? info.elementDhw : null,
        };
        const elementPower = estimateHeatBatteryElementPower(mode, this.elementPowerW);

        await this.addEnergy(elementPower, now);
        await Promise.all([
            this.setValue('measure_heatbattery_shower_minutes', current.showerMinutes),
            this.setValue('measure_heatbattery_temperature_top', numberOrNull(hb?.topTemperature)),
            this.setValue('measure_heatbattery_temperature_middle', numberOrNull(hb?.middleTemperature)),
            this.setValue('measure_heatbattery_temperature_bottom', numberOrNull(hb?.bottomTemperature)),
            // A mode that this app does not know yet is only shown as a number
            this.setValue('measure_alle_mode', info ? String(info.id) : null),
            this.setValue('alle_mode_number', mode),
            this.setValue('measure_power', Math.round(elementPower)),
            this.setValue('measure_heatbattery_charging', info ? info.charging : null),
            this.setValue('measure_heatbattery_discharging', current.discharging),
            this.setValue('measure_heatbattery_boost', info ? info.boost : null),
            this.setValue('measure_heatbattery_element', current.element),
            this.setValue('measure_heatbattery_antilegionella', current.antilegionella),
        ]);

        await this.runTriggers(this.previous, current);
        await this.runElementTriggers(this.previous.element, current.element, now);

        // Keep the last known value when a reading is missing
        this.previous = {
            mode: current.mode ?? this.previous.mode,
            showerMinutes: current.showerMinutes ?? this.previous.showerMinutes,
            antilegionella: current.antilegionella ?? this.previous.antilegionella,
            discharging: current.discharging ?? this.previous.discharging,
            element: current.element ?? this.previous.element,
        };
    }

    private async runTriggers(previous: HeatBatteryState, current: HeatBatteryState): Promise<void> {
        const {flow} = this.homey;

        if (current.mode !== null && previous.mode !== null && current.mode !== previous.mode) {
            await flow.getDeviceTriggerCard('heatbattery_mode_changed').trigger(this, {
                mode: this.getModeTitle(current.mode),
                mode_id: current.mode,
                previous_mode: this.getModeTitle(previous.mode),
            }).catch(this.logError);
        }

        if (current.showerMinutes !== null && previous.showerMinutes !== null && current.showerMinutes < previous.showerMinutes) {
            await flow.getDeviceTriggerCard('heatbattery_shower_minutes_below').trigger(
                this,
                {shower_minutes: current.showerMinutes},
                {previous: previous.showerMinutes, current: current.showerMinutes},
            ).catch(this.logError);
        }

        if (current.antilegionella !== null && previous.antilegionella !== null && current.antilegionella !== previous.antilegionella) {
            await flow.getDeviceTriggerCard('heatbattery_antilegionella_changed')
                .trigger(this, {}, {active: current.antilegionella}).catch(this.logError);
        }

        if (current.discharging !== null && previous.discharging !== null && current.discharging !== previous.discharging) {
            await flow.getDeviceTriggerCard('heatbattery_discharging_changed')
                .trigger(this, {}, {active: current.discharging}).catch(this.logError);
        }
    }

    private async runElementTriggers(previous: boolean | null, element: boolean | null, now: number): Promise<void> {
        if (element === null) {
            return;
        }
        const {flow} = this.homey;

        if (previous !== null && element !== previous) {
            await flow.getDeviceTriggerCard('heatbattery_element_changed')
                .trigger(this, {}, {on: element}).catch(this.logError);
        }

        if (!element) {
            this.elementOnSince = null;
            return;
        }
        if (this.elementOnSince === null) {
            this.elementOnSince = now;
            this.elementMinutesReported = 0;
        }
        // Report every whole minute once, so a flow can start after exactly the chosen number of minutes
        const minutesOn = Math.min(MAX_ELEMENT_MINUTES_REPORTED, Math.floor((now - this.elementOnSince) / MS_PER_MINUTE));
        while (this.elementMinutesReported < minutesOn) {
            this.elementMinutesReported++;
            await flow.getDeviceTriggerCard('heatbattery_element_on_for')
                .trigger(this, {}, {minutes: this.elementMinutesReported}).catch(this.logError);
        }
    }

    private getModeTitle(mode: number): string {
        return getAllElectricMode(mode)?.title[this.getLanguage()] ?? String(mode);
    }
}

module.exports = QuattHeatBatteryDevice;
