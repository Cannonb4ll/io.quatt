import {CicStats} from "./cic-stats";

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;

/** Heat capacity of water in Wh per liter per kelvin */
const WATER_WH_PER_LITER_KELVIN = 1.163;

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Supervisory control modes of a Quatt All-Electric system (qcAllE.allESupervisoryControlMode).
 *
 * The names follow the Home Assistant Quatt integration. The flags are an interpretation:
 * modes 0, 1, 2, 3, 4 and 14 have been observed on a real All-Electric Duo (November 2026),
 * the other modes have not been seen yet, so their flags may need correction.
 *
 * An All-Electric system has two electric elements (Quatt All-Electric user manual V2, sections 3.2 and 3.3.2):
 * a backup element for hot water in the HeatBattery (modes 3, 4 and 5) and a 2 kW backup heater
 * for central heating at the HeatCharger (modes 6, 7, 9 and 15). The CiC reports neither.
 */
export interface AllElectricModeInfo {
    id: number;
    key: string;
    title: { en: string; nl: string };
    /** The HeatBattery is being charged */
    charging: boolean;
    /** The HeatBattery delivers heat to the central heating */
    discharging: boolean;
    /** The backup element for hot water, in the HeatBattery, is expected to be on (used for the power estimate) */
    elementDhw: boolean;
    /** The backup heater for central heating, at the HeatCharger, is expected to be on (used for the power estimate) */
    elementCh: boolean;
    /** One of the two elements is expected to be on */
    element: boolean;
    /** Boost of the HeatBattery is active */
    boost: boolean;
}

const mode = (
    id: number,
    key: string,
    en: string,
    nl: string,
    flags: Partial<Pick<AllElectricModeInfo, 'charging' | 'discharging' | 'elementDhw' | 'elementCh' | 'boost'>> = {},
): AllElectricModeInfo => ({
    id,
    key,
    title: {en, nl},
    charging: flags.charging ?? false,
    discharging: flags.discharging ?? false,
    elementDhw: flags.elementDhw ?? false,
    elementCh: flags.elementCh ?? false,
    element: (flags.elementDhw ?? false) || (flags.elementCh ?? false),
    boost: flags.boost ?? false,
});

export const ALL_ELECTRIC_MODES: AllElectricModeInfo[] = [
    mode(0, 'idle', 'Idle', 'Rust'),
    mode(1, 'pre_post_pumping', 'Pre/post pumping', 'Voor- of napompen'),
    mode(2, 'charge_normal', 'Charge - normal', 'Laden - normaal', {charging: true}),
    mode(3, 'charge_boost', 'Charge - boost', 'Laden - boost', {charging: true, elementDhw: true, boost: true}),
    mode(4, 'charge_backup', 'Charge - backup', 'Laden - element', {charging: true, elementDhw: true}),
    mode(5, 'charge_normal_backup', 'Charge - normal backup', 'Laden - normaal met element', {charging: true, elementDhw: true}),
    mode(6, 'charge_ch_backup', 'Charge - CH backup', 'Laden - element voor cv', {charging: true, elementCh: true}),
    mode(7, 'ch_backup', 'CH backup', 'Element voor cv', {elementCh: true}),
    mode(8, 'discharge', 'Discharge', 'Ontladen', {discharging: true}),
    mode(9, 'discharge_ch_backup', 'Discharge - CH backup', 'Ontladen - element voor cv', {discharging: true, elementCh: true}),
    mode(10, 'sticky_pump_protection', 'Sticky pump protection', 'Pompbescherming'),
    mode(11, 'pre_post_pump_to_charging', 'Pre/post pump to charging', 'Pompen naar laden'),
    mode(12, 'pre_post_pump_to_discharging', 'Pre/post pump to discharging', 'Pompen naar ontladen'),
    mode(13, 'charge_chill_cooling', 'Charge - chill cooling', 'Laden - koelen met Chill', {charging: true}),
    mode(14, 'charge_dynamic_prices', 'Charge - dynamic prices', 'Laden - dynamische prijzen', {charging: true}),
    mode(
        15, 'charge_dynamic_prices_ch_backup',
        'Charge - dynamic prices CH backup', 'Laden - dynamische prijzen, element voor cv',
        {charging: true, elementCh: true},
    ),
];

export function getAllElectricMode(id: number | string | null | undefined): AllElectricModeInfo | null {
    if (id === null || id === undefined || id === '') {
        return null;
    }
    // A mode as text must be a whole number, like the ids of the capability and of the flow card
    const numericId = typeof id === 'string' ? (/^\d+$/.test(id.trim()) ? Number(id) : NaN) : id;
    return ALL_ELECTRIC_MODES.find((m) => m.id === numericId) ?? null;
}

/**
 * True when the local CiC feed contains All-Electric data (HeatBattery or All-Electric control).
 */
export function isAllElectric(stats: CicStats | null | undefined): stats is CicStats {
    if (!stats) {
        return false;
    }
    const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);
    return isObject(stats.hb) || isObject(stats.qcAllE);
}

/**
 * Quatt lists a 2 kW back-up heater for central heating (All-Electric user manual V2, section 3.3.2) and gives
 * no separate figure for the element in the HeatBattery. The default for that element is 1950 W: during a boost
 * on a HeatBattery XL the electricity figure of the Quatt app was 1930 to 1950 W above the outdoor units and the
 * compressor (one observation). A P1 meter measured about 1830 to 1910 W on that system.
 */
export const DEFAULT_ELEMENT_POWER_W = 1950;
export const DEFAULT_CH_ELEMENT_POWER_W = 2000;

/**
 * Assumed standby power of the HeatCharger in W. The CiC reports exactly 0 W at rest and Quatt publishes no figure.
 * This is an assumption, not a measurement: a Quatt outdoor unit reports 5.9 W at rest in the same feed.
 */
export const DEFAULT_STANDBY_POWER_W = 6;

/** A setting as a number of zero or more, or the fallback when it is missing or invalid */
export function numberSetting(value: unknown, fallback: number): number {
    let parsed = NaN;
    if (typeof value === 'number') {
        parsed = value;
    } else if (typeof value === 'string' && value.trim() !== '') {
        parsed = Number(value);
    }
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Estimated electrical power of the backup element for hot water in the HeatBattery:
 * the configured power whenever the current mode uses that element, otherwise 0. The CiC does not report it.
 */
export function estimateHeatBatteryElementPower(
    modeId: number | null | undefined,
    elementPowerW: number,
): number {
    const power = isFiniteNumber(elementPowerW) ? Math.max(0, elementPowerW) : 0;
    return getAllElectricMode(modeId)?.elementDhw ? power : 0;
}

/**
 * Estimated electrical power of the HeatCharger: the measured compressor power (hc.electricalPower),
 * plus the estimated power of the backup heater for central heating when the current mode uses it,
 * plus an assumed standby power. The CiC reports neither the heater nor the standby power.
 * The element for hot water is not included: that is counted at the HeatBattery.
 */
export function estimateHeatChargerPower(
    compressorPowerW: number | null | undefined,
    modeId: number | null | undefined,
    chElementPowerW: number,
    standbyPowerW = 0,
): { compressor: number; chElement: number; standby: number; total: number } {
    const compressor = isFiniteNumber(compressorPowerW) ? Math.max(0, compressorPowerW) : 0;
    const elementPower = isFiniteNumber(chElementPowerW) ? Math.max(0, chElementPowerW) : 0;
    const chElement = getAllElectricMode(modeId)?.elementCh ? elementPower : 0;
    const standby = isFiniteNumber(standbyPowerW) ? Math.max(0, standbyPowerW) : 0;
    return {compressor, chElement, standby, total: compressor + chElement + standby};
}

/**
 * The flow card "heating pressure drops below" starts when the pressure has stayed below the chosen value for a minute.
 * A little less than 60 seconds, because the readings are never exactly 10 seconds apart: with 60 seconds,
 * the reading a minute after the drop would often come a few milliseconds too early and the flow would start one reading late.
 */
export const PRESSURE_BELOW_MS = 55 * 1000;

export interface PressureSample {
    /** Time of the reading in ms since epoch */
    timestamp: number;
    pressure: number;
}

/**
 * True at the first reading where the pressure, after it dropped below the threshold, has stayed below it
 * for at least minMs without interruption. The pressure that the CiC reports fluctuates, so a single reading
 * below the threshold is not enough. A pressure that is already below the threshold at the oldest reading
 * did not drop below it as far as we know, so that does not count.
 * `history` holds the recent readings, oldest first; the last one is the current reading.
 */
export function belowThresholdFor(history: PressureSample[], threshold: number, minMs: number): boolean {
    /** How long the pressure has been below the threshold at this reading, or null when it is not or did not drop */
    const durationBelowAt = (endIndex: number): number | null => {
        if (endIndex < 0 || endIndex >= history.length || !(history[endIndex].pressure < threshold)) {
            return null;
        }
        let start = endIndex;
        while (start > 0 && history[start - 1].pressure < threshold) {
            start--;
        }
        return start > 0 ? history[endIndex].timestamp - history[start].timestamp : null;
    };
    const last = history.length - 1;
    const now = durationBelowAt(last);
    if (now === null || now < minMs) {
        return false;
    }
    const before = durationBelowAt(last - 1);
    return before === null || before < minMs;
}

/**
 * Energy in kWh between two power readings (trapezoid rule). Returns 0 for invalid or too long gaps.
 */
export function integrateKwh(
    previousPowerW: number,
    previousTimestamp: number,
    powerW: number,
    timestamp: number,
    maxGapMs: number,
): number {
    const dt = timestamp - previousTimestamp;
    if (!(dt > 0) || dt > maxGapMs || !Number.isFinite(previousPowerW) || !Number.isFinite(powerW)) {
        return 0;
    }
    return ((previousPowerW + powerW) / 2) * (dt / MS_PER_HOUR) / 1000;
}

/**
 * Average of the three HeatBattery temperatures, or null when one is missing.
 */
export function averageHeatBatteryTemperature(
    top: number | null | undefined,
    middle: number | null | undefined,
    bottom: number | null | undefined,
): number | null {
    const values = [top, middle, bottom].filter(isFiniteNumber);
    return values.length === 3 ? (values[0] + values[1] + values[2]) / 3 : null;
}

export type HeatBatterySize = 'm' | 'l' | 'xl';

/**
 * Volume of the Quatt HeatBattery per size in liters
 * (Quatt All-Electric user manual V2, section 3.3.3: M 147 l, L 187 l, XL 282 l).
 * The local CiC feed does not report the size, so the user selects it in the settings of the HeatBattery.
 */
export const HEAT_BATTERY_LITERS: Readonly<Record<HeatBatterySize, number>> = {m: 147, l: 187, xl: 282};

/**
 * The volume in liters that belongs to a size setting ('m', 'l' or 'xl'),
 * or null when the size has not been set or is not known to this app.
 */
export function getHeatBatteryLiters(size: unknown): number | null {
    if (typeof size !== 'string' || !Object.prototype.hasOwnProperty.call(HEAT_BATTERY_LITERS, size)) {
        return null;
    }
    return HEAT_BATTERY_LITERS[size as HeatBatterySize];
}

/**
 * Estimated heat in kWh that a change of the average temperature adds to the water of the HeatBattery.
 * Negative when the HeatBattery cooled down, null when a temperature or the volume is unknown.
 */
export function estimateHeatKwh(
    temperatureStart: number | null | undefined,
    temperatureEnd: number | null | undefined,
    liters: number | null | undefined,
): number | null {
    if (!isFiniteNumber(temperatureStart) || !isFiniteNumber(temperatureEnd) || !isFiniteNumber(liters) || liters <= 0) {
        return null;
    }
    return (temperatureEnd - temperatureStart) * liters * WATER_WH_PER_LITER_KELVIN / 1000;
}

export interface ChargeSample {
    /** Time of the sample in ms since epoch */
    timestamp: number;
    mode: number | null;
    /** hc.electricalPower in W (compressor only) */
    compressorPower: number | null;
    showerMinutes: number | null;
    topTemperature: number | null;
    middleTemperature: number | null;
    bottomTemperature: number | null;
}

export interface ChargeSessionSummary {
    startedAt: number;
    endedAt: number;
    durationMinutes: number;
    compressorKwh: number;
    elementMinutes: number;
    elementKwh: number;
    totalKwh: number;
    showerMinutesStart: number | null;
    showerMinutesEnd: number | null;
    showerMinutesLowest: number | null;
    /** Charging modes in order of appearance, consecutive duplicates removed, e.g. [2, 4, 2] */
    modes: number[];
    /**
     * Average of the three HeatBattery temperatures, for the heat estimate: just before the charge, and the highest
     * one from the last charging reading until the charge is closed. The shower minutes at the end work the same way.
     */
    averageTemperatureStart: number | null;
    averageTemperatureEnd: number | null;
}

export interface ChargeTrackerOptions {
    /** Estimated power in W of the backup element for hot water (the element in the HeatBattery) */
    elementPowerW: number;
    /** A charge ends after this long without a charging mode */
    endAfterMs: number;
    /** Gaps between samples longer than this are not integrated */
    maxGapMs: number;
}

export interface ChargeTrackerResult {
    started: boolean;
    /**
     * The shower minutes at the start of the charge that started with this sample: the same value as
     * showerMinutesStart in the summary of that charge. Null when no charge started, or when they are unknown.
     */
    showerMinutesStart: number | null;
    completed: ChargeSessionSummary | null;
}

interface ActiveSession {
    startedAt: number;
    lastChargingAt: number;
    compressorKwh: number;
    elementMs: number;
    showerMinutesStart: number | null;
    showerMinutesEnd: number | null;
    showerMinutesLowest: number | null;
    modes: number[];
    averageTemperatureStart: number | null;
    averageTemperatureEnd: number | null;
}

/**
 * Detects charges of the HeatBattery from the All-Electric mode and sums the energy of the HeatCharger.
 * Feed it one sample per poll. A charge starts at the first charging mode and ends when no charging
 * mode has been seen for endAfterMs.
 */
export class ChargeSessionTracker {
    private options: ChargeTrackerOptions;
    private session: ActiveSession | null = null;
    private lastSample: ChargeSample | null = null;

    constructor(options: ChargeTrackerOptions) {
        this.options = {...options};
    }

    setOptions(options: Partial<ChargeTrackerOptions>): void {
        this.options = {...this.options, ...options};
    }

    isCharging(): boolean {
        return this.session !== null;
    }

    update(sample: ChargeSample): ChargeTrackerResult {
        const charging = getAllElectricMode(sample.mode)?.charging ?? false;
        const previous = this.lastSample;
        this.lastSample = sample;

        if (this.session && previous) {
            this.addEnergy(this.session, previous, sample);
        }

        let started = false;
        let showerMinutesStart: number | null = null;
        if (!this.session && charging) {
            this.session = this.startSession(previous, sample);
            started = true;
            showerMinutesStart = this.session.showerMinutesStart;
        }

        let completed: ChargeSessionSummary | null = null;
        if (this.session) {
            this.addSample(this.session, sample, charging);
            if (!charging && sample.timestamp - this.session.lastChargingAt >= this.options.endAfterMs) {
                completed = this.finish(this.session);
                this.session = null;
            }
        }

        return {started, showerMinutesStart, completed};
    }

    /** Energy between two samples: measured for the compressor, time based for the element */
    private addEnergy(session: ActiveSession, previous: ChargeSample, sample: ChargeSample): void {
        const dt = sample.timestamp - previous.timestamp;
        if (!(dt > 0) || dt > this.options.maxGapMs) {
            return;
        }
        session.compressorKwh += integrateKwh(
            previous.compressorPower ?? 0, previous.timestamp,
            sample.compressorPower ?? 0, sample.timestamp,
            this.options.maxGapMs,
        );
        // Only the element for hot water belongs to a charge of the HeatBattery
        if (getAllElectricMode(previous.mode)?.elementDhw) {
            session.elementMs += dt;
        }
    }

    private startSession(previous: ChargeSample | null, sample: ChargeSample): ActiveSession {
        // The reading just before the charge is the best start value: the first charging reading can already differ
        const isRecent = previous !== null && sample.timestamp - previous.timestamp <= this.options.maxGapMs;
        const reference = isRecent ? previous : sample;
        // The flow cards need a number for the shower minutes at the start. So when the reading before the charge
        // has none, they are those of the first charging reading.
        const showerMinutesStart = reference.showerMinutes ?? sample.showerMinutes;
        return {
            startedAt: sample.timestamp,
            lastChargingAt: sample.timestamp,
            compressorKwh: 0,
            elementMs: 0,
            showerMinutesStart,
            showerMinutesEnd: sample.showerMinutes,
            showerMinutesLowest: showerMinutesStart,
            modes: [],
            averageTemperatureStart: averageHeatBatteryTemperature(
                reference.topTemperature, reference.middleTemperature, reference.bottomTemperature,
            ),
            averageTemperatureEnd: null,
        };
    }

    private addSample(session: ActiveSession, sample: ChargeSample, charging: boolean): void {
        session.showerMinutesLowest = minNullable(session.showerMinutesLowest, sample.showerMinutes);
        const averageTemperature = averageHeatBatteryTemperature(
            sample.topTemperature, sample.middleTemperature, sample.bottomTemperature,
        );

        if (!charging || sample.mode === null) {
            // Between the last charging reading and the moment the charge is closed, the HeatBattery can still
            // warm up a little (post pumping) or cool down (hot water is used). The end values are the highest
            // ones of that period, so hot water that is used right after a charge does not lower its result.
            session.showerMinutesEnd = maxNullable(session.showerMinutesEnd, sample.showerMinutes);
            session.averageTemperatureEnd = maxNullable(session.averageTemperatureEnd, averageTemperature);
            return;
        }

        // A charging reading: the end values start again from this reading
        session.showerMinutesEnd = sample.showerMinutes ?? session.showerMinutesEnd;
        session.averageTemperatureEnd = averageTemperature ?? session.averageTemperatureEnd;
        session.lastChargingAt = sample.timestamp;
        if (session.modes[session.modes.length - 1] !== sample.mode) {
            session.modes.push(sample.mode);
        }
    }

    private finish(session: ActiveSession): ChargeSessionSummary {
        const compressorKwh = round(session.compressorKwh, 3);
        const elementKwh = round((session.elementMs / MS_PER_HOUR) * this.options.elementPowerW / 1000, 3);
        const durationMinutes = Math.max(0, (session.lastChargingAt - session.startedAt) / MS_PER_MINUTE);
        return {
            startedAt: session.startedAt,
            endedAt: session.lastChargingAt,
            durationMinutes: round(durationMinutes, 1),
            compressorKwh,
            elementMinutes: round(session.elementMs / MS_PER_MINUTE, 1),
            elementKwh,
            // The sum of the two parts as they are reported, so the three numbers of a charge always add up
            totalKwh: round(compressorKwh + elementKwh, 3),
            showerMinutesStart: session.showerMinutesStart,
            showerMinutesEnd: session.showerMinutesEnd,
            showerMinutesLowest: session.showerMinutesLowest,
            modes: [...session.modes],
            averageTemperatureStart: session.averageTemperatureStart === null ? null : round(session.averageTemperatureStart, 2),
            averageTemperatureEnd: session.averageTemperatureEnd === null ? null : round(session.averageTemperatureEnd, 2),
        };
    }
}

function minNullable(a: number | null | undefined, b: number | null | undefined): number | null {
    const values = [a, b].filter(isFiniteNumber);
    return values.length ? Math.min(...values) : null;
}

function maxNullable(a: number | null | undefined, b: number | null | undefined): number | null {
    const values = [a, b].filter(isFiniteNumber);
    return values.length ? Math.max(...values) : null;
}

function round(value: number, decimals: number): number {
    const factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
}
