import * as fs from 'fs';
import * as path from 'path';
import {
    ALL_ELECTRIC_MODES,
    ChargeSample,
    ChargeSessionSummary,
    ChargeSessionTracker,
    ChargeTrackerOptions,
    DEFAULT_CH_ELEMENT_POWER_W,
    DEFAULT_ELEMENT_POWER_W,
    DEFAULT_STANDBY_POWER_W,
    HEAT_BATTERY_LITERS,
    PRESSURE_BELOW_MS,
    PressureSample,
    averageHeatBatteryTemperature,
    belowThresholdFor,
    estimateHeatBatteryElementPower,
    estimateHeatChargerPower,
    estimateHeatKwh,
    getAllElectricMode,
    getHeatBatteryLiters,
    integrateKwh,
    isAllElectric,
    numberSetting,
} from './all-electric';
import {CicStats} from './cic-stats';

interface ChargeFixture {
    start: string;
    intervalSeconds: number;
    rows: Omit<ChargeSample, 'timestamp'>[];
}

function readExample<T>(name: string): T {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '../../examples', name), 'utf8')) as T;
}

const payload = readExample<CicStats>('all-electric-duo-payload.json');
const charge = readExample<ChargeFixture>('all-electric-charge.json');
const boost = readExample<ChargeFixture>('all-electric-boost.json');

/** The readings of a logged charge as one sample per minute */
function samplesOf(fixture: ChargeFixture): ChargeSample[] {
    const start = Date.parse(fixture.start);
    return fixture.rows.map((row, index) => ({...row, timestamp: start + index * fixture.intervalSeconds * 1000}));
}

/** The charge of 25 November 2026 (8:51 to 10:08 local time), as logged on a real All-Electric Duo */
function chargeSamples(): ChargeSample[] {
    return samplesOf(charge);
}

/** Feed all samples to a tracker and return the summaries of the finished charges */
function completedCharges(tracker: ChargeSessionTracker, samples: ChargeSample[]): ChargeSessionSummary[] {
    const summaries: ChargeSessionSummary[] = [];
    for (const sample of samples) {
        const {completed} = tracker.update(sample);
        if (completed) {
            summaries.push(completed);
        }
    }
    return summaries;
}

describe('All-Electric modes', () => {
    it('knows all 16 modes in order', () => {
        expect(ALL_ELECTRIC_MODES.map((mode) => mode.id)).toEqual([...Array(16).keys()]);
        for (const mode of ALL_ELECTRIC_MODES) {
            expect(mode.title.en.length).toBeGreaterThan(0);
            expect(mode.title.nl.length).toBeGreaterThan(0);
        }
    });

    it('derives charging, discharging, the two elements and boost', () => {
        const ids = (flag: 'charging' | 'discharging' | 'elementDhw' | 'elementCh' | 'element' | 'boost') =>
            ALL_ELECTRIC_MODES.filter((mode) => mode[flag]).map((mode) => mode.id);
        expect(ids('charging')).toEqual([2, 3, 4, 5, 6, 13, 14, 15]);
        expect(ids('discharging')).toEqual([8, 9]);
        // The element for hot water in the HeatBattery
        expect(ids('elementDhw')).toEqual([3, 4, 5]);
        // The backup heater for central heating at the HeatCharger
        expect(ids('elementCh')).toEqual([6, 7, 9, 15]);
        expect(ids('element')).toEqual([3, 4, 5, 6, 7, 9, 15]);
        expect(ids('boost')).toEqual([3]);
    });

    it('uses one element at a time, and the names of the modes for central heating say so', () => {
        for (const mode of ALL_ELECTRIC_MODES) {
            expect(mode.elementDhw && mode.elementCh).toBe(false);
            expect(mode.element).toBe(mode.elementDhw || mode.elementCh);
            expect(mode.elementCh).toBe(mode.title.en.includes('CH backup'));
            expect(mode.elementCh).toBe(mode.title.nl.toLowerCase().includes('element voor cv'));
        }
    });

    it('accepts numbers and strings and rejects unknown values', () => {
        expect(getAllElectricMode(14)?.title.nl).toBe('Laden - dynamische prijzen');
        expect(getAllElectricMode('4')?.elementDhw).toBe(true);
        expect(getAllElectricMode(16)).toBeNull();
        expect(getAllElectricMode(null)).toBeNull();
        expect(getAllElectricMode('')).toBeNull();
        expect(getAllElectricMode('abc')).toBeNull();
    });

    it('accepts only whole numbers of an existing mode', () => {
        expect(getAllElectricMode(0)?.key).toBe('idle');
        expect(getAllElectricMode('0')?.key).toBe('idle');
        expect(getAllElectricMode(15)?.key).toBe('charge_dynamic_prices_ch_backup');
        expect(getAllElectricMode(' 15 ')?.key).toBe('charge_dynamic_prices_ch_backup');
        expect(getAllElectricMode('02')?.key).toBe('charge_normal');
        for (const invalid of [-1, 2.5, NaN, Infinity, 16, 99, '-1', '2.5', '4abc', '4 4', 'four', ' ', undefined]) {
            expect(getAllElectricMode(invalid)).toBeNull();
        }
    });

    it('has a unique key and unique names for every mode', () => {
        for (const values of [
            ALL_ELECTRIC_MODES.map((mode) => mode.key),
            ALL_ELECTRIC_MODES.map((mode) => mode.title.en),
            ALL_ELECTRIC_MODES.map((mode) => mode.title.nl),
        ]) {
            expect(new Set(values).size).toBe(16);
        }
    });

    it('never charges and discharges at the same time, and boosts only while charging with the element', () => {
        for (const mode of ALL_ELECTRIC_MODES) {
            expect(mode.charging && mode.discharging).toBe(false);
            if (mode.boost) {
                expect(mode.charging && mode.elementDhw).toBe(true);
            }
        }
    });
});

describe('isAllElectric', () => {
    it('recognizes the All-Electric Duo payload', () => {
        expect(isAllElectric(payload)).toBe(true);
    });

    it('rejects a payload without All-Electric data', () => {
        expect(isAllElectric({...payload, hb: null, qcAllE: null})).toBe(false);
        expect(isAllElectric({...payload, hb: undefined, qcAllE: undefined})).toBe(false);
        expect(isAllElectric(null)).toBe(false);
        expect(isAllElectric(undefined)).toBe(false);
    });

    it('needs the HeatBattery or the All-Electric control, not the HeatCharger alone', () => {
        expect(isAllElectric({...payload, qcAllE: null})).toBe(true);
        expect(isAllElectric({...payload, hb: null})).toBe(true);
        expect(isAllElectric({...payload, hb: null, qcAllE: null, hc: payload.hc})).toBe(false);
    });

    it('rejects values that are not objects', () => {
        const broken = (value: unknown) => ({...payload, hb: value, qcAllE: value}) as unknown as CicStats;
        for (const value of ['', 'hb', 0, 1, true, false, []]) {
            expect(isAllElectric(broken(value))).toBe(false);
        }
    });

    it('recognizes the payloads of a hybrid Quatt as not All-Electric', () => {
        for (const name of ['quatt-cic-payload-example.json', 'quatt-cic-payload-example2.json']) {
            expect(isAllElectric(readExample<CicStats>(name))).toBe(false);
        }
    });
});

describe('power and energy', () => {
    it('counts the element for hot water at the HeatBattery, in exactly its modes', () => {
        expect(estimateHeatBatteryElementPower(4, 1900)).toBe(1900);
        expect(estimateHeatBatteryElementPower(3, 1900)).toBe(1900);
        expect(estimateHeatBatteryElementPower(2, 1900)).toBe(0);
        // Mode 7 uses the backup heater for central heating: that is not the element in the HeatBattery
        expect(estimateHeatBatteryElementPower(7, 1900)).toBe(0);
        expect(estimateHeatBatteryElementPower(null, 1900)).toBe(0);
        expect(estimateHeatBatteryElementPower(undefined, 1900)).toBe(0);
        expect(estimateHeatBatteryElementPower(16, 1900)).toBe(0);
        for (const mode of ALL_ELECTRIC_MODES) {
            expect(estimateHeatBatteryElementPower(mode.id, 2000)).toBe([3, 4, 5].includes(mode.id) ? 2000 : 0);
        }
    });

    it('never gives a negative or invalid element power', () => {
        expect(estimateHeatBatteryElementPower(4, -100)).toBe(0);
        expect(estimateHeatBatteryElementPower(4, NaN)).toBe(0);
        expect(estimateHeatBatteryElementPower(4, Infinity)).toBe(0);
        expect(estimateHeatBatteryElementPower(4, 0)).toBe(0);
    });

    it('counts the compressor, the backup heater for central heating and the standby power at the HeatCharger', () => {
        // The element for hot water (mode 4) is not counted at the HeatCharger
        expect(estimateHeatChargerPower(790, 4, 2000)).toEqual({compressor: 790, chElement: 0, standby: 0, total: 790});
        expect(estimateHeatChargerPower(790, 2, 2000, 6)).toEqual({compressor: 790, chElement: 0, standby: 6, total: 796});
        expect(estimateHeatChargerPower(790, 6, 2000, 6)).toEqual({compressor: 790, chElement: 2000, standby: 6, total: 2796});
        expect(estimateHeatChargerPower(null, 7, 2000)).toEqual({compressor: 0, chElement: 2000, standby: 0, total: 2000});
        // At rest the CiC reports 0 W: only the assumed standby power is left
        expect(estimateHeatChargerPower(0, 0, 2000, 6)).toEqual({compressor: 0, chElement: 0, standby: 6, total: 6});
        expect(estimateHeatChargerPower(-5, null, 2000, 6)).toEqual({compressor: 0, chElement: 0, standby: 6, total: 6});
        expect(estimateHeatChargerPower(790, 16, 2000, 6)).toEqual({compressor: 790, chElement: 0, standby: 6, total: 796});
    });

    it('adds the backup heater for central heating in exactly its modes', () => {
        for (const mode of ALL_ELECTRIC_MODES) {
            const heater = [6, 7, 9, 15].includes(mode.id);
            expect(estimateHeatChargerPower(500, mode.id, 2000, 6)).toEqual({
                compressor: 500,
                chElement: heater ? 2000 : 0,
                standby: 6,
                total: heater ? 2506 : 506,
            });
        }
    });

    it('never gives a negative or invalid power', () => {
        expect(estimateHeatChargerPower(500, 7, -100)).toEqual({compressor: 500, chElement: 0, standby: 0, total: 500});
        expect(estimateHeatChargerPower(500, 7, NaN, NaN)).toEqual({compressor: 500, chElement: 0, standby: 0, total: 500});
        expect(estimateHeatChargerPower(500, 2, 2000, -6)).toEqual({compressor: 500, chElement: 0, standby: 0, total: 500});
        expect(estimateHeatChargerPower(undefined, 7, 2000)).toEqual({compressor: 0, chElement: 2000, standby: 0, total: 2000});
        expect(estimateHeatChargerPower(NaN, 2, 2000)).toEqual({compressor: 0, chElement: 0, standby: 0, total: 0});
        expect(estimateHeatChargerPower(Infinity, undefined, 2000, 6)).toEqual({compressor: 0, chElement: 0, standby: 6, total: 6});
        expect(estimateHeatChargerPower(0, 7, 0, 0)).toEqual({compressor: 0, chElement: 0, standby: 0, total: 0});
    });

    it('has defaults for the two elements, and an assumed standby power', () => {
        // Quatt gives no figure for the element for hot water: 1950 W follows from the Quatt app during a boost
        expect(DEFAULT_ELEMENT_POWER_W).toBe(1950);
        // The backup heater for central heating that Quatt lists
        expect(DEFAULT_CH_ELEMENT_POWER_W).toBe(2000);
        // An assumption: a Quatt outdoor unit reports 5.9 W at rest, the HeatCharger itself reports 0 W
        expect(DEFAULT_STANDBY_POWER_W).toBe(6);
    });

    it('reads a setting as a number of zero or more, with a fallback', () => {
        expect(numberSetting(1900, 2000)).toBe(1900);
        expect(numberSetting('1900', 2000)).toBe(1900);
        expect(numberSetting(' 5.9 ', 6)).toBe(5.9);
        expect(numberSetting(0, 6)).toBe(0);
        expect(numberSetting('0', 6)).toBe(0);
        for (const invalid of ['', ' ', 'abc', '12abc', null, undefined, NaN, Infinity, -1, '-1', true, {}, []]) {
            expect(numberSetting(invalid, 2000)).toBe(2000);
        }
    });

    it('integrates with the trapezoid rule and skips invalid or long gaps', () => {
        expect(integrateKwh(1000, 0, 1000, 3600000, 7200000)).toBeCloseTo(1, 6);
        expect(integrateKwh(0, 0, 1000, 3600000, 7200000)).toBeCloseTo(0.5, 6);
        expect(integrateKwh(1000, 0, 1000, 3600000, 60000)).toBe(0);
        expect(integrateKwh(1000, 1000, 1000, 1000, 60000)).toBe(0);
        expect(integrateKwh(1000, 2000, 1000, 1000, 60000)).toBe(0);
        expect(integrateKwh(NaN, 0, 1000, 1000, 60000)).toBe(0);
    });

    it('averages the HeatBattery temperatures', () => {
        expect(averageHeatBatteryTemperature(60, 50, 40)).toBe(50);
        expect(averageHeatBatteryTemperature(60, null, 40)).toBeNull();
        expect(averageHeatBatteryTemperature(60, undefined, 40)).toBeNull();
    });
});

describe('ChargeSessionTracker', () => {
    // 1900 W is the element power that was measured on the system of this charge
    const options: ChargeTrackerOptions = {elementPowerW: 1900, endAfterMs: 3 * 60000, maxGapMs: 5 * 60000};

    it('reproduces the charge of 25 November', () => {
        const tracker = new ChargeSessionTracker(options);
        const results = chargeSamples().map((sample) => tracker.update(sample));

        // The charge starts at the third sample: the first one is idle, the second one is pre pumping
        expect(results.map((result) => result.started).indexOf(true)).toBe(2);
        expect(results.filter((result) => result.started)).toHaveLength(1);
        expect(results.filter((result) => result.completed)).toHaveLength(1);

        const [summary] = completedCharges(new ChargeSessionTracker(options), chargeSamples());
        // From the first charging reading at 7:51:59 UTC to the last one at 9:08:59, through three minutes of pumping
        expect(summary.startedAt).toBe(Date.parse('2026-11-25T07:51:59Z'));
        expect(summary.endedAt).toBe(Date.parse('2026-11-25T09:08:59Z'));
        expect(summary.durationMinutes).toBe(77);
        // The logger of that day reported 0.78 kWh: it counted every reading of the whole period as one minute.
        // The charge itself, from its first charging reading, is 0.775 kWh.
        expect(summary.compressorKwh).toBeCloseTo(0.775, 3);
        expect(summary.elementMinutes).toBe(9);
        // 9 minutes at 1900 W
        expect(summary.elementKwh).toBeCloseTo(0.285, 3);
        expect(summary.totalKwh).toBeCloseTo(1.06, 3);
        // 24 in the reading just before the charge; hot water was used at the start
        expect(summary.showerMinutesStart).toBe(24);
        expect(summary.showerMinutesLowest).toBe(22);
        expect(summary.showerMinutesEnd).toBe(47);
        expect(summary.modes).toEqual([2, 4, 2]);
        // (53.47 + 52.56 + 27.78) / 3 just before the charge. At the end the highest average from the last charging
        // reading (55.05) until the charge is closed three minutes later (55.13)
        expect(summary.averageTemperatureStart).toBe(44.6);
        expect(summary.averageTemperatureEnd).toBe(55.13);
        expect(tracker.isCharging()).toBe(false);
    });

    it('gives the temperatures for the heat estimate of that charge', () => {
        const [summary] = completedCharges(new ChargeSessionTracker(options), chargeSamples());
        const heat = (size: string) => estimateHeatKwh(
            summary.averageTemperatureStart, summary.averageTemperatureEnd, getHeatBatteryLiters(size),
        );
        // A rise of 10.53 K: 10.53 * liters * 1.163 Wh/(L*K)
        expect(heat('m')).toBeCloseTo(1.8, 2);
        expect(heat('l')).toBeCloseTo(2.29, 2);
        expect(heat('xl')).toBeCloseTo(3.45, 2);
        expect(heat('unknown')).toBeNull();
    });

    it('reproduces the boost of 17 November', () => {
        const tracker = new ChargeSessionTracker({...options, elementPowerW: 2000});
        const [summary, ...others] = completedCharges(tracker, samplesOf(boost));
        expect(others).toEqual([]);

        expect(summary.startedAt).toBe(Date.parse('2026-11-17T14:00:59Z'));
        expect(summary.endedAt).toBe(Date.parse('2026-11-17T14:28:59Z'));
        expect(summary.durationMinutes).toBe(28);
        // The logger reported 0.37 kWh over the whole period
        expect(summary.compressorKwh).toBeCloseTo(0.362, 3);
        // The element is on during the whole boost: 29 readings of one minute at 2000 W
        expect(summary.elementMinutes).toBe(29);
        expect(summary.elementKwh).toBeCloseTo(0.967, 3);
        expect(summary.totalKwh).toBeCloseTo(1.329, 3);
        expect(summary.showerMinutesStart).toBe(43);
        expect(summary.showerMinutesLowest).toBe(43);
        expect(summary.showerMinutesEnd).toBe(50);
        expect(summary.modes).toEqual([3]);
        expect(summary.averageTemperatureStart).toBe(51.94);
        // 57.31 at the last charging reading; post pumping lifts it to 57.83 in the next three minutes
        expect(summary.averageTemperatureEnd).toBe(57.83);
        // 5.89 K in 282 liters: more heat than the 1.33 kWh of electricity, because the compressor is a heat pump
        expect(estimateHeatKwh(summary.averageTemperatureStart, summary.averageTemperatureEnd, getHeatBatteryLiters('xl')))
            .toBeCloseTo(1.93, 2);
    });

    it('uses the element power that is set while the charge is running', () => {
        const tracker = new ChargeSessionTracker(options);
        const samples = chargeSamples();
        completedCharges(tracker, samples.slice(0, 10));
        tracker.setOptions({elementPowerW: 2000});
        const [summary] = completedCharges(tracker, samples.slice(10));
        // 9 minutes at 2000 W
        expect(summary.elementKwh).toBeCloseTo(0.3, 3);
    });

    it('does not end a charge during a short pause', () => {
        const tracker = new ChargeSessionTracker(options);
        const sample = (minute: number, mode: number): ChargeSample => ({
            timestamp: minute * 60000,
            mode,
            compressorPower: 700,
            showerMinutes: 30,
            topTemperature: 50,
            middleTemperature: 45,
            bottomTemperature: 35,
        });
        expect(tracker.update(sample(0, 0)).started).toBe(false);
        expect(tracker.update(sample(1, 2)).started).toBe(true);
        expect(tracker.update(sample(2, 1)).completed).toBeNull();
        expect(tracker.update(sample(3, 2)).completed).toBeNull();
        expect(tracker.update(sample(4, 0)).completed).toBeNull();
        expect(tracker.update(sample(5, 0)).completed).toBeNull();
        // 3 minutes after the last charging reading
        const {completed} = tracker.update(sample(6, 0));
        expect(completed?.durationMinutes).toBe(2);
        expect(completed?.modes).toEqual([2]);
        expect(tracker.isCharging()).toBe(false);
    });

    it('does not count energy over a gap in the readings', () => {
        const tracker = new ChargeSessionTracker(options);
        const sample = (minute: number, mode: number, compressorPower: number): ChargeSample => ({
            timestamp: minute * 60000,
            mode,
            compressorPower,
            showerMinutes: null,
            topTemperature: null,
            middleTemperature: null,
            bottomTemperature: null,
        });
        tracker.update(sample(0, 2, 600));
        tracker.update(sample(1, 2, 600));
        // No readings for 30 minutes, for example because the CiC was unreachable
        tracker.update(sample(31, 2, 600));
        tracker.update(sample(32, 2, 600));
        const [summary] = completedCharges(tracker, [sample(33, 0, 0), sample(36, 0, 0)]);
        // Minutes 0-1 and 31-32 at 600 W, minute 32-33 from 600 W to 0 W: 0.010 + 0.010 + 0.005 kWh
        expect(summary.compressorKwh).toBeCloseTo(0.025, 3);
        expect(summary.durationMinutes).toBe(32);
        expect(summary.showerMinutesStart).toBeNull();
        expect(summary.averageTemperatureStart).toBeNull();
        expect(summary.averageTemperatureEnd).toBeNull();
    });
});

describe('HeatBattery size', () => {
    it('knows the volume of the three sizes', () => {
        // Quatt All-Electric user manual V2, section 3.3.3
        expect(HEAT_BATTERY_LITERS).toEqual({m: 147, l: 187, xl: 282});
        expect(getHeatBatteryLiters('m')).toBe(147);
        expect(getHeatBatteryLiters('l')).toBe(187);
        expect(getHeatBatteryLiters('xl')).toBe(282);
    });

    it('gives no volume when the size is not set or not known', () => {
        const unknown: unknown[] = [
            'unknown', '', 'M', 'XL', 'xxl', 's', 'toString', 'constructor', '__proto__', 'hasOwnProperty',
            282, 0, null, undefined, true, {}, [], ['m'],
        ];
        for (const size of unknown) {
            expect(getHeatBatteryLiters(size)).toBeNull();
        }
    });
});

describe('heat estimate', () => {
    it('follows the temperature change and the volume', () => {
        // 10 K * liters * 1.163 Wh/(L*K)
        expect(estimateHeatKwh(40, 50, 147)).toBeCloseTo(1.70961, 5);
        expect(estimateHeatKwh(40, 50, 187)).toBeCloseTo(2.17481, 5);
        expect(estimateHeatKwh(40, 50, 282)).toBeCloseTo(3.27966, 5);
        expect(estimateHeatKwh(50, 50, 282)).toBe(0);
    });

    it('is negative when the HeatBattery cooled down', () => {
        expect(estimateHeatKwh(55, 45, 282)).toBeCloseTo(-3.27966, 5);
    });

    it('is unknown when a temperature or the volume is missing', () => {
        expect(estimateHeatKwh(null, 50, 282)).toBeNull();
        expect(estimateHeatKwh(40, null, 282)).toBeNull();
        expect(estimateHeatKwh(40, undefined, 282)).toBeNull();
        expect(estimateHeatKwh(40, 50, null)).toBeNull();
        expect(estimateHeatKwh(40, 50, undefined)).toBeNull();
        expect(estimateHeatKwh(40, 50, 0)).toBeNull();
        expect(estimateHeatKwh(40, 50, -282)).toBeNull();
        expect(estimateHeatKwh(NaN, 50, 282)).toBeNull();
        expect(estimateHeatKwh(40, Infinity, 282)).toBeNull();
        expect(estimateHeatKwh(40, 50, NaN)).toBeNull();
    });
});

describe('ChargeSessionTracker in other situations', () => {
    const options: ChargeTrackerOptions = {elementPowerW: 2000, endAfterMs: 3 * 60000, maxGapMs: 5 * 60000};
    const sample = (minute: number, mode: number | null, values: Partial<ChargeSample> = {}): ChargeSample => ({
        timestamp: minute * 60000,
        mode,
        compressorPower: 600,
        showerMinutes: 30,
        topTemperature: 50,
        middleTemperature: 45,
        bottomTemperature: 40,
        ...values,
    });
    /** One reading per minute with the given modes, followed by idle readings until the charge has ended */
    const run = (modes: (number | null)[], tracker = new ChargeSessionTracker(options)): ChargeSessionSummary[] =>
        completedCharges(tracker, [...modes, 0, 0, 0, 0].map((mode, minute) => sample(minute, mode)));

    it('takes the start values from the reading just before the charge', () => {
        const [summary] = completedCharges(new ChargeSessionTracker(options), [
            sample(0, 0, {showerMinutes: 20, topTemperature: 40, middleTemperature: 40, bottomTemperature: 40}),
            sample(1, 2, {showerMinutes: 21, topTemperature: 41, middleTemperature: 41, bottomTemperature: 41}),
            sample(2, 2, {showerMinutes: 25, topTemperature: 46, middleTemperature: 46, bottomTemperature: 46}),
            sample(3, 0, {showerMinutes: 26, topTemperature: 47, middleTemperature: 47, bottomTemperature: 47}),
            sample(6, 0, {showerMinutes: 27, topTemperature: 48, middleTemperature: 48, bottomTemperature: 48}),
        ]);
        expect(summary.showerMinutesStart).toBe(20);
        // The lowest value counts from that same reading
        expect(summary.showerMinutesLowest).toBe(20);
        expect(summary.averageTemperatureStart).toBe(40);
        // The HeatBattery still warms up after the last charging reading: the end values are the highest ones
        expect(summary.showerMinutesEnd).toBe(27);
        expect(summary.averageTemperatureEnd).toBe(48);
        expect(summary.startedAt).toBe(60000);
        expect(summary.endedAt).toBe(120000);
        expect(summary.durationMinutes).toBe(1);
    });

    it('does not lower the end values when hot water is used right after the charge', () => {
        const [summary] = completedCharges(new ChargeSessionTracker(options), [
            sample(0, 0, {showerMinutes: 12, topTemperature: 44, middleTemperature: 40, bottomTemperature: 30}),
            sample(1, 2, {showerMinutes: 12, topTemperature: 44, middleTemperature: 40, bottomTemperature: 30}),
            sample(2, 2, {showerMinutes: 20, topTemperature: 50, middleTemperature: 48, bottomTemperature: 46}),
            // A shower starts in the minutes before the charge is closed
            sample(3, 1, {showerMinutes: 19, topTemperature: 50, middleTemperature: 47, bottomTemperature: 44}),
            sample(4, 0, {showerMinutes: 18, topTemperature: 50, middleTemperature: 46, bottomTemperature: 41}),
            sample(5, 0, {showerMinutes: 18, topTemperature: 50, middleTemperature: 45, bottomTemperature: 39}),
        ]);
        // The values of the last charging reading, at minute 2
        expect(summary.showerMinutesEnd).toBe(20);
        expect(summary.averageTemperatureEnd).toBe(48);
        expect(summary.showerMinutesLowest).toBe(12);
        expect(estimateHeatKwh(summary.averageTemperatureStart, summary.averageTemperatureEnd, 282)).toBeCloseTo(3.28, 2);
    });

    it('starts the end values again when the charge continues after a pause', () => {
        const [summary] = completedCharges(new ChargeSessionTracker(options), [
            sample(0, 2, {showerMinutes: 20, topTemperature: 46, middleTemperature: 46, bottomTemperature: 46}),
            // A pause with a higher reading
            sample(1, 1, {showerMinutes: 25, topTemperature: 49, middleTemperature: 49, bottomTemperature: 49}),
            // Charging again, while hot water is used: lower than during the pause
            sample(2, 2, {showerMinutes: 21, topTemperature: 47, middleTemperature: 47, bottomTemperature: 47}),
            sample(3, 0, {showerMinutes: 21, topTemperature: 47, middleTemperature: 47, bottomTemperature: 47}),
            sample(5, 0, {showerMinutes: 20, topTemperature: 46.5, middleTemperature: 46.5, bottomTemperature: 46.5}),
        ]);
        expect(summary.showerMinutesEnd).toBe(21);
        expect(summary.averageTemperatureEnd).toBe(47);
    });

    it('takes the start values from the first charging reading when there is no recent reading before it', () => {
        const start = {showerMinutes: 21, topTemperature: 41, middleTemperature: 41, bottomTemperature: 41};
        // The very first reading is already charging
        const [first] = completedCharges(new ChargeSessionTracker(options), [
            sample(0, 2, start), sample(1, 2), sample(2, 0), sample(5, 0),
        ]);
        expect(first.showerMinutesStart).toBe(21);
        expect(first.averageTemperatureStart).toBe(41);

        // The reading before the charge is older than the longest gap
        const [afterGap] = completedCharges(new ChargeSessionTracker(options), [
            sample(0, 0, {showerMinutes: 10, topTemperature: 30, middleTemperature: 30, bottomTemperature: 30}),
            sample(6, 2, start), sample(7, 2), sample(8, 0), sample(11, 0),
        ]);
        expect(afterGap.showerMinutesStart).toBe(21);
        expect(afterGap.averageTemperatureStart).toBe(41);
    });

    it('reports the shower minutes of just before the charge at its start, the same as in the summary', () => {
        const tracker = new ChargeSessionTracker(options);
        // Hot water is used while the charge starts, so the shower minutes drop with every reading
        // (the readings of the charge of 28 November 2026: 42, 36 and 33)
        expect(tracker.update(sample(0, 0, {showerMinutes: 42}))).toMatchObject({started: false, showerMinutesStart: null});
        expect(tracker.update(sample(1, 1, {showerMinutes: 36}))).toMatchObject({started: false, showerMinutesStart: null});
        expect(tracker.update(sample(2, 2, {showerMinutes: 33}))).toMatchObject({started: true, showerMinutesStart: 36});
        // Only the reading that starts the charge has the value
        expect(tracker.update(sample(3, 2, {showerMinutes: 31}))).toMatchObject({started: false, showerMinutesStart: null});
        const result = tracker.update(sample(4, 0, {showerMinutes: 35}));
        expect(result).toMatchObject({started: false, showerMinutesStart: null, completed: null});

        const [summary] = completedCharges(tracker, [sample(7, 0, {showerMinutes: 35})]);
        expect(summary.showerMinutesStart).toBe(36);
        expect(summary.showerMinutesLowest).toBe(31);
    });

    it('reports the shower minutes of the first charging reading at the start when there is no reading before it', () => {
        // The very first reading is already charging
        const first = new ChargeSessionTracker(options);
        expect(first.update(sample(0, 2, {showerMinutes: 21}))).toMatchObject({started: true, showerMinutesStart: 21});

        // The reading before the charge is older than the longest gap
        const afterGap = new ChargeSessionTracker(options);
        afterGap.update(sample(0, 0, {showerMinutes: 10}));
        expect(afterGap.update(sample(6, 2, {showerMinutes: 21}))).toMatchObject({started: true, showerMinutesStart: 21});

        // The reading before the charge has no shower minutes
        const withoutValue = new ChargeSessionTracker(options);
        withoutValue.update(sample(0, 0, {showerMinutes: null}));
        expect(withoutValue.update(sample(1, 2, {showerMinutes: 21}))).toMatchObject({started: true, showerMinutesStart: 21});
        const [summary] = completedCharges(withoutValue, [sample(2, 0, {showerMinutes: 25}), sample(5, 0, {showerMinutes: 25})]);
        expect(summary.showerMinutesStart).toBe(21);
        expect(summary.showerMinutesLowest).toBe(21);

        // No reading has shower minutes: unknown
        const unknown = new ChargeSessionTracker(options);
        unknown.update(sample(0, 0, {showerMinutes: null}));
        expect(unknown.update(sample(1, 2, {showerMinutes: null}))).toMatchObject({started: true, showerMinutesStart: null});
    });

    it('keeps a charge going through readings without a mode or with an unknown mode', () => {
        const [summary, ...others] = run([0, 2, null, 16, 2]);
        expect(others).toEqual([]);
        expect(summary.durationMinutes).toBe(3);
        expect(summary.modes).toEqual([2]);
    });

    it('ends a charge that stops with an unknown mode or without a mode', () => {
        for (const mode of [16, null]) {
            const tracker = new ChargeSessionTracker(options);
            expect(tracker.update(sample(0, 2)).started).toBe(true);
            expect(tracker.update(sample(1, mode)).completed).toBeNull();
            expect(tracker.update(sample(2, mode)).completed).toBeNull();
            expect(tracker.update(sample(3, mode)).completed?.durationMinutes).toBe(0);
            expect(tracker.isCharging()).toBe(false);
        }
    });

    it('reports two charges that follow each other separately', () => {
        const tracker = new ChargeSessionTracker(options);
        const summaries = completedCharges(tracker, [2, 2, 0, 0, 0, 0, 14, 14, 14, 0, 0, 0, 0].map((mode, minute) => sample(minute, mode)));
        expect(summaries.map((summary) => [summary.startedAt / 60000, summary.endedAt / 60000, summary.modes]))
            .toEqual([[0, 1, [2]], [6, 8, [14]]]);
    });

    it('starts a charge only once', () => {
        const tracker = new ChargeSessionTracker(options);
        const started = [0, 2, 2, 1, 2, 4, 2, 0, 2, 0, 0, 0].map((mode, minute) => tracker.update(sample(minute, mode)).started);
        expect(started.filter(Boolean)).toHaveLength(1);
        expect(started.indexOf(true)).toBe(1);
    });

    it('lists the charging modes in order and a mode again when it returns', () => {
        expect(run([2, 2, 14, 14, 2, 3, 3, 2, 13, 15, 5, 6])[0].modes).toEqual([2, 14, 2, 3, 2, 13, 15, 5, 6]);
        // Modes that are not charging are not listed
        expect(run([2, 1, 2, 7, 2, 8, 2])[0].modes).toEqual([2]);
    });

    it('counts the element while its mode is active', () => {
        // Minutes 1 to 3 in mode 4
        const [summary] = run([2, 4, 4, 2, 2]);
        expect(summary.elementMinutes).toBe(2);
        expect(summary.elementKwh).toBeCloseTo(2 / 60 * 2, 3);
        // 600 W in every reading, from the start at minute 0 until the charge is closed at minute 7
        expect(summary.compressorKwh).toBeCloseTo(7 / 60 * 0.6, 3);
        expect(summary.totalKwh).toBeCloseTo(summary.compressorKwh + summary.elementKwh, 3);
    });

    it('counts the element for hot water in exactly its modes, not the backup heater for central heating', () => {
        for (const mode of ALL_ELECTRIC_MODES.filter((entry) => entry.charging)) {
            const [summary] = run([mode.id, mode.id, mode.id]);
            // From minute 0 to minute 3: the reading after the charge closes the last minute
            expect(summary.elementMinutes).toBe([3, 4, 5].includes(mode.id) ? 3 : 0);
        }
    });

    it('counts the compressor energy of a pause and of the minutes after the charge as part of it', () => {
        // Mode 7 heats the central heating with the backup heater, during a pause of the charge.
        // That heater is not the element of the HeatBattery, so it is not part of the charge.
        const [summary] = run([2, 7, 2]);
        expect(summary.durationMinutes).toBe(2);
        expect(summary.elementMinutes).toBe(0);
        expect(summary.elementKwh).toBe(0);
        // 600 W from minute 0 until the charge is closed at minute 5
        expect(summary.compressorKwh).toBeCloseTo(5 / 60 * 0.6, 3);
    });

    it('reports a total that is the compressor plus the element as they are reported', () => {
        // Minutes 0 to 2 in mode 4 (element), charging until minute 2, closed at minute 5.
        // Compressor: 5 minutes at 124.8 W is 0.0104 kWh. Element: 2 minutes at 1512 W is 0.0504 kWh.
        const tracker = new ChargeSessionTracker({...options, elementPowerW: 1512});
        const samples = [4, 4, 2, 0, 0, 0, 0].map((mode, minute) => sample(minute, mode, {compressorPower: 124.8}));
        const [summary] = completedCharges(tracker, samples);
        expect(summary.compressorKwh).toBe(0.01);
        expect(summary.elementKwh).toBe(0.05);
        // Not 0.061, the rounded sum of the values before rounding (0.0608 kWh): the three numbers add up
        expect(summary.totalKwh).toBe(0.06);
    });

    it('does not count energy when the readings have no power', () => {
        const tracker = new ChargeSessionTracker(options);
        const samples = [2, 2, 2, 0, 0, 0, 0].map((mode, minute) => sample(minute, mode, {compressorPower: null}));
        const [summary] = completedCharges(tracker, samples);
        expect(summary.compressorKwh).toBe(0);
        expect(summary.totalKwh).toBe(0);
    });

    it('keeps the last shower minutes and temperatures when later readings miss them', () => {
        const missing = {showerMinutes: null, topTemperature: null, middleTemperature: null, bottomTemperature: null};
        const [summary] = completedCharges(new ChargeSessionTracker(options), [
            sample(0, 2, {showerMinutes: 20}),
            sample(1, 2, {showerMinutes: 12, topTemperature: 60, middleTemperature: 60, bottomTemperature: 60}),
            sample(2, 2, missing),
            sample(3, 0, missing),
            sample(6, 0, {...missing, topTemperature: 70}),
        ]);
        expect(summary.showerMinutesStart).toBe(20);
        expect(summary.showerMinutesLowest).toBe(12);
        expect(summary.showerMinutesEnd).toBe(12);
        expect(summary.averageTemperatureStart).toBe(45);
        // One temperature alone is not an average
        expect(summary.averageTemperatureEnd).toBe(60);
    });

    it('follows a changed end time while a charge is running', () => {
        const tracker = new ChargeSessionTracker(options);
        tracker.update(sample(0, 2));
        tracker.setOptions({endAfterMs: 10 * 60000});
        for (let minute = 1; minute < 10; minute++) {
            expect(tracker.update(sample(minute, 0)).completed).toBeNull();
        }
        expect(tracker.update(sample(10, 0)).completed).not.toBeNull();
    });

    it('rounds the values of a charge', () => {
        const tracker = new ChargeSessionTracker({...options, elementPowerW: 1234.5678});
        const samples = [4, 4, 0, 0, 0, 0].map((mode, minute) => sample(minute + 1 / 7, mode, {
            compressorPower: 617.98, topTemperature: 53.7, middleTemperature: 53.94, bottomTemperature: 43.81,
        }));
        const [summary] = completedCharges(tracker, samples);
        const decimals = (value: number | null) => (String(value).split('.')[1] ?? '').length;
        expect(decimals(summary.durationMinutes)).toBeLessThanOrEqual(1);
        expect(decimals(summary.elementMinutes)).toBeLessThanOrEqual(1);
        expect(decimals(summary.compressorKwh)).toBeLessThanOrEqual(3);
        expect(decimals(summary.elementKwh)).toBeLessThanOrEqual(3);
        expect(decimals(summary.totalKwh)).toBeLessThanOrEqual(3);
        expect(decimals(summary.averageTemperatureStart)).toBeLessThanOrEqual(2);
        expect(decimals(summary.averageTemperatureEnd)).toBeLessThanOrEqual(2);
    });
});

describe('pressure below a value for some time', () => {
    const MINUTE = 60000;
    /** One reading per interval, oldest first */
    const history = (pressures: number[], intervalSeconds = 10): PressureSample[] =>
        pressures.map((pressure, index) => ({timestamp: 1000000 + index * intervalSeconds * 1000, pressure}));
    /** For every reading: would a flow with this threshold start at that reading? */
    const starts = (pressures: number[], threshold: number, intervalSeconds = 10): boolean[] =>
        pressures.map((_, index) => belowThresholdFor(history(pressures, intervalSeconds).slice(0, index + 1), threshold, MINUTE));

    it('starts once, a minute after the pressure went below the value', () => {
        // Readings every 10 seconds: two at 1.6 bar, then 1.4 bar
        const result = starts([1.6, 1.6, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4], 1.5);
        // Below from index 2; 60 seconds later is index 8
        expect(result.indexOf(true)).toBe(8);
        expect(result.filter(Boolean)).toHaveLength(1);
    });

    it('does not start for a short dip', () => {
        expect(starts([1.6, 1.4, 1.6, 1.6, 1.6, 1.6, 1.6, 1.6, 1.6], 1.5)).not.toContain(true);
        // 50 seconds below is not a minute
        expect(starts([1.6, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.6, 1.6, 1.6], 1.5)).not.toContain(true);
    });

    it('starts counting again after an interruption', () => {
        const result = starts([1.4, 1.4, 1.4, 1.4, 1.6, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4], 1.5);
        // The second period below starts at index 5; a minute later is index 11
        expect(result.indexOf(true)).toBe(11);
        expect(result.filter(Boolean)).toHaveLength(1);
    });

    it('starts again when the pressure drops below the value a second time', () => {
        const low = [1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4];
        const result = starts([1.6, ...low, 1.6, ...low], 1.5);
        expect(result.filter(Boolean)).toHaveLength(2);
        expect(result.indexOf(true)).toBe(7);
        expect(result.lastIndexOf(true)).toBe(15);
    });

    it('is not below when the pressure equals the value', () => {
        expect(starts([1.6, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5], 1.5)).not.toContain(true);
        expect(starts([1.6, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5], 1.6).indexOf(true)).toBe(7);
        // Below the value for 50 seconds, and exactly at the value a minute after the drop: that ends the period
        expect(starts([1.6, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.5, 1.5], 1.5)).not.toContain(true);
    });

    it('lets every value start at its own moment while the pressure keeps dropping', () => {
        const dropping = [1.7, 1.6, 1.6, 1.5, 1.5, 1.5, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4];
        // Below 1.65 from index 1, below 1.55 from index 3, below 1.45 from index 6
        expect(starts(dropping, 1.65).indexOf(true)).toBe(7);
        expect(starts(dropping, 1.55).indexOf(true)).toBe(9);
        expect(starts(dropping, 1.45).indexOf(true)).toBe(12);
        expect(starts(dropping, 1.35)).not.toContain(true);
    });

    it('works with slower readings', () => {
        // Every 30 seconds: below from index 1, a minute later is index 3
        expect(starts([1.6, 1.4, 1.4, 1.4, 1.4, 1.4], 1.5, 30)).toEqual([false, false, false, true, false, false]);
        // Every 60 seconds: the first reading a minute after the pressure went below the value
        expect(starts([1.6, 1.4, 1.4, 1.4], 1.5, 60)).toEqual([false, false, true, false]);
        // Every 2 seconds
        const fast = starts([1.6, ...Array(40).fill(1.4)], 1.5, 2);
        expect(fast.indexOf(true)).toBe(31);
        expect(fast.filter(Boolean)).toHaveLength(1);
    });

    it('counts a minute with room for readings that are not exactly 10 seconds apart', () => {
        expect(PRESSURE_BELOW_MS).toBeGreaterThan(50000);
        expect(PRESSURE_BELOW_MS).toBeLessThan(60000);
        // Real readings: the sixth reading after the drop comes 59.97 seconds after it
        const seconds = [0, 10.01, 20.03, 29.99, 40.02, 50, 59.98, 69.98, 80.01];
        const readings = seconds.map((second, index) => ({timestamp: Math.round(second * 1000), pressure: index < 2 ? 1.6 : 1.4}));
        const starts = readings.map((_, index) => belowThresholdFor(readings.slice(0, index + 1), 1.5, PRESSURE_BELOW_MS));
        // Below from the reading at 20.03 seconds; 50 seconds later not yet, 59.98 seconds later it starts
        expect(starts).toEqual([false, false, false, false, false, false, false, false, true]);
        expect(readings[8].timestamp - readings[2].timestamp).toBe(59980);
        // With exactly 60 seconds the flow would have started one reading later
        expect(belowThresholdFor(readings, 1.5, MINUTE)).toBe(false);
    });

    it('needs readings', () => {
        expect(belowThresholdFor([], 1.5, MINUTE)).toBe(false);
        expect(belowThresholdFor(history([1.4]), 1.5, MINUTE)).toBe(false);
        expect(belowThresholdFor(history([1.6, 1.4]), 1.5, MINUTE)).toBe(false);
        // With no waiting time the first reading below the value starts the flow
        expect(belowThresholdFor(history([1.6, 1.4]), 1.5, 0)).toBe(true);
        expect(belowThresholdFor(history([1.6, 1.4, 1.4]), 1.5, 0)).toBe(false);
    });

    it('does not start when the pressure was already below the value at the first reading', () => {
        // After a restart of the app with a low pressure: it did not drop below the value as far as the app knows
        expect(starts([1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.1, 1.1], 1.5)).not.toContain(true);
        expect(belowThresholdFor(history([1.4]), 1.5, 0)).toBe(false);
        // Once it has been at or above the value, a new drop counts
        expect(starts([1.2, 1.2, 1.5, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2], 1.5).indexOf(true)).toBe(9);
    });
});
