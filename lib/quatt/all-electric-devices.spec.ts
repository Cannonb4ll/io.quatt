/**
 * Tests of the All-Electric drivers and devices against a small fake of the Homey SDK.
 *
 * The fake checks what Homey would check: capability values against the capability definitions and
 * flow tokens against the flow card definitions in app.json. The CiC is replaced by a mocked HTTP client.
 */
import * as fs from 'fs';
import * as path from 'path';
import PairSession from 'homey/lib/PairSession';
import {RestClient} from 'typed-rest-client/RestClient';
import {ALL_ELECTRIC_MODES, HEAT_BATTERY_LITERS} from './all-electric';
import {CicStatsCache} from './cic-cache';
import {CicStats} from './cic-stats';
import {QuattLocator} from './locator';

jest.mock('typed-rest-client/RestClient');

jest.mock('homey', () => {
    class SimpleClass {
        logs: unknown[][] = [];
        errors: unknown[][] = [];

        log(...args: unknown[]): void {
            this.logs.push(args);
        }

        error(...args: unknown[]): void {
            this.errors.push(args);
        }
    }

    class Device extends SimpleClass {
        homey: { checkCapabilityValue(id: string, value: unknown): void } | undefined;
        driver: unknown;
        fake = {
            id: '',
            capabilities: new Map<string, unknown>(),
            settings: {} as Record<string, unknown>,
            store: {} as Record<string, unknown>,
            data: {} as Record<string, unknown>,
            available: true,
            unavailableMessage: null as string | null,
        };

        getId(): string {
            return this.fake.id;
        }

        hasCapability(id: string): boolean {
            return this.fake.capabilities.has(id);
        }

        getCapabilityValue(id: string): unknown {
            return this.fake.capabilities.get(id) ?? null;
        }

        async setCapabilityValue(id: string, value: unknown): Promise<void> {
            if (!this.hasCapability(id)) {
                throw new Error(`Invalid Capability: ${id}`);
            }
            this.homey?.checkCapabilityValue(id, value);
            this.fake.capabilities.set(id, value);
        }

        async addCapability(id: string): Promise<void> {
            this.fake.capabilities.set(id, null);
        }

        getSettings(): Record<string, unknown> {
            return {...this.fake.settings};
        }

        getSetting(key: string): unknown {
            return this.fake.settings[key];
        }

        getStoreValue(key: string): unknown {
            return this.fake.store[key];
        }

        async setStoreValue(key: string, value: unknown): Promise<void> {
            this.fake.store[key] = value;
        }

        getData(): Record<string, unknown> {
            return this.fake.data;
        }

        getAvailable(): boolean {
            return this.fake.available;
        }

        async setAvailable(): Promise<void> {
            this.fake.available = true;
            this.fake.unavailableMessage = null;
        }

        async setUnavailable(message: string): Promise<void> {
            this.fake.available = false;
            this.fake.unavailableMessage = message;
        }
    }

    class Driver extends SimpleClass {
        homey: unknown;
        manifest: unknown;
        devices: Device[] = [];

        getDevices(): Device[] {
            return this.devices;
        }
    }

    const sdk = {Device, Driver};
    return {__esModule: true, default: sdk, ...sdk};
}, {virtual: true});

const HOSTNAME = 'CIC-00000000-0000-0000-0000-000000000000';
const OTHER_HOSTNAME = 'CIC-11111111-1111-1111-1111-111111111111';
const ADDRESS = '192.168.1.10';
const NEW_ADDRESS = '192.168.1.99';

type FlowArgs = Record<string, unknown>;
type FlowState = Record<string, unknown>;
type RunListener = (args: FlowArgs, state: FlowState) => Promise<boolean>;

interface FakeDevice {
    homey: unknown;
    driver: unknown;
    logs: unknown[][];
    errors: unknown[][];
    fake: {
        id: string;
        capabilities: Map<string, unknown>;
        settings: Record<string, unknown>;
        store: Record<string, unknown>;
        data: Record<string, unknown>;
        available: boolean;
        unavailableMessage: string | null;
    };
    onInit(): Promise<void>;
    onUninit(): Promise<void>;
    onSettings(event: { oldSettings: unknown; newSettings: unknown; changedKeys: string[] }): Promise<string | void>;
    getId(): string;
    hasCapability(id: string): boolean;
    getCapabilityValue(id: string): unknown;
    getAvailable(): boolean;
}

interface FakeDriver {
    homey: unknown;
    manifest: unknown;
    devices: FakeDevice[];
    errors: unknown[][];
    onInit(): Promise<void>;
    onPair(session: PairSession): Promise<void>;
}

type Translated = { en: string; nl: string };

interface ManifestSetting {
    id: string;
    type: string;
    value?: unknown;
    min?: number;
    max?: number;
    label: Translated;
    hint?: Translated;
    values?: { id: string; label: Translated }[];
}

interface ManifestFlowCard {
    id: string;
    title: Translated;
    tokens?: { name: string; type: string; title: Translated }[];
    args?: { name: string; type: string; filter?: string; values?: { id: string; title: Translated }[] }[];
}

interface Manifest {
    version: string;
    capabilities: Record<string, {
        type: string;
        title: Translated;
        values?: { id: string; title: Translated }[];
        uiComponent?: string | null;
        icon?: string;
        insights?: boolean;
    }>;
    drivers: {
        id: string;
        name: Translated;
        class: string;
        capabilities: string[];
        capabilitiesOptions?: Record<string, { title?: Translated; decimals?: number; approximated?: boolean }>;
        settings?: ManifestSetting[];
        images?: Record<string, string>;
        icon?: string;
    }[];
    flow: Record<'triggers' | 'conditions', ManifestFlowCard[]>;
    widgets?: Record<string, { name: Translated }>;
}

interface Reading {
    mode?: number | null;
    compressorPower?: number;
    showerMinutes?: number;
    topTemperature?: number;
    middleTemperature?: number;
    bottomTemperature?: number;
    pressure?: number;
    antilegionella?: boolean;
}

function readJson<T>(file: string): T {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '../..', file), 'utf8')) as T;
}

interface Fixture {
    start: string;
    intervalSeconds: number;
    rows: Reading[];
}

const manifest = readJson<Manifest>('app.json');
// Two charges as logged on a real All-Electric Duo, one reading per minute
const charge = readJson<Fixture>('examples/all-electric-charge.json');
const boost = readJson<Fixture>('examples/all-electric-boost.json');

/** A fresh All-Electric payload as the CiC returns it, with the given values */
function reading(values: Reading = {}): CicStats {
    const stats = readJson<CicStats>('examples/all-electric-duo-payload.json');
    stats.hb = {
        topTemperature: values.topTemperature ?? 53.7,
        middleTemperature: values.middleTemperature ?? 53.94,
        bottomTemperature: values.bottomTemperature ?? 43.81,
        showerMinutes: values.showerMinutes ?? 44,
    };
    stats.hc = {
        electricalPower: values.compressorPower ?? 617.98,
        chHeatExchangerInletTemperature: 35.44,
        distributionSystemSupplyTemperature: 33.6,
        heatingSystemPressure: values.pressure ?? 2.1,
    };
    stats.qcAllE = {
        allESupervisoryControlMode: values.mode === undefined ? 14 : values.mode,
        isAntilegionellaActive: values.antilegionella ?? false,
    };
    return stats;
}

/** A payload of a hybrid Quatt, without All-Electric data */
function hybridReading(): CicStats {
    return {...reading(), hb: null, hc: null, qcAllE: null};
}

/** The reading of a logged charge that belongs to the current time */
function fixtureReading(fixture: Fixture, override: (index: number) => Reading = () => ({})): CicStats {
    const elapsed = Date.now() - Date.parse(fixture.start);
    const index = Math.min(fixture.rows.length - 1, Math.max(0, Math.floor(elapsed / (fixture.intervalSeconds * 1000))));
    return reading({...fixture.rows[index], ...override(index)});
}

/** The charge of 25 November. The pressure is made to drop halfway, for the flow card of the pressure. */
function chargeReading(): CicStats {
    return fixtureReading(charge, (index) => ({pressure: index < 50 ? 1.5 : 1.1}));
}

/** The boost of 17 November */
function boostReading(): CicStats {
    return fixtureReading(boost);
}

/** One minute before the first reading of the charge of 25 November. The charge runs from 7:51:59 to 9:08:59 UTC. */
const BEFORE_THE_CHARGE = Date.UTC(2026, 10, 25, 7, 49, 0);
/** One minute before the first reading of the boost of 17 November. The boost runs from 14:00:59 to 14:28:59 UTC. */
const BEFORE_THE_BOOST = Date.UTC(2026, 10, 17, 13, 58, 0);

function driverManifest(id: string): Manifest['drivers'][number] {
    const entry = manifest.drivers.find((driver) => driver.id === id);
    if (!entry) {
        throw new Error(`No driver ${id} in app.json`);
    }
    return entry;
}

/** Homey with drivers, devices, flows and the CiCs on the network */
class World {
    /** address -> the reading a CiC at that address returns. No entry means nothing answers there. */
    readonly cics = new Map<string, () => CicStats>();
    /** The address of every HTTP request that was made */
    readonly requests: string[] = [];
    /** Flows of the user: a trigger card with its arguments */
    readonly flows: { card: string; args: FlowArgs }[] = [];
    /** Every flow that was started, with the tokens it received */
    readonly started: { card: string; args: FlowArgs; tokens: Record<string, unknown> }[] = [];
    /** Every trigger call of a device, whether or not a flow listens */
    readonly triggered: { card: string; tokens: Record<string, unknown>; state: FlowState }[] = [];
    readonly devices: FakeDevice[] = [];

    /** The language of Homey */
    language = 'nl';

    private readonly listeners = new Map<string, RunListener>();
    private readonly drivers = new Map<string, FakeDriver>();

    readonly homey = {
        manifest,
        i18n: {getLanguage: () => this.language},
        cloud: {getLocalAddress: async () => '192.168.1.2:80'},
        __: (key: string) => key,
        setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
        setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
        clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
        clearInterval: (timer: NodeJS.Timeout) => clearInterval(timer),
        drivers: {
            getDriver: (id: string): FakeDriver => {
                const driver = this.drivers.get(id);
                if (!driver) {
                    throw new Error(`Driver Not Initialized: ${id}`);
                }
                return driver;
            },
        },
        flow: {
            getDeviceTriggerCard: (id: string) => this.getTriggerCard(id),
            getConditionCard: (id: string) => {
                this.findCard('conditions', id);
                return {registerRunListener: (listener: RunListener) => this.listeners.set(id, listener)};
            },
        },
        checkCapabilityValue: (id: string, value: unknown) => this.checkCapabilityValue(id, value),
    };

    respond(address: string): { statusCode: number; result: CicStats } {
        this.requests.push(address);
        const cic = this.cics.get(address);
        if (!cic) {
            throw new Error(`connect ECONNREFUSED ${address}:8080`);
        }
        return {statusCode: 200, result: cic()};
    }

    async addDriver(id: string): Promise<FakeDriver> {
        let driver = this.drivers.get(id);
        if (!driver) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const DriverClass = require(`../../drivers/${id}/driver`) as new () => FakeDriver;
            driver = new DriverClass();
            driver.homey = this.homey;
            driver.manifest = manifest.drivers.find((entry) => entry.id === id);
            this.drivers.set(id, driver);
            await driver.onInit();
        }
        return driver;
    }

    async addDevice(
        driverId: string,
        options: { address?: string; hostname?: string; settings?: Record<string, unknown>; without?: string[] } = {},
    ): Promise<FakeDevice> {
        const driver = await this.addDriver(driverId);
        const driverManifest = manifest.drivers.find((entry) => entry.id === driverId);
        if (!driverManifest) {
            throw new Error(`No driver ${driverId} in app.json`);
        }
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const DeviceClass = require(`../../drivers/${driverId}/device`) as new () => FakeDevice;
        const device = new DeviceClass();
        device.homey = this.homey;
        device.driver = driver;
        device.fake.id = `device-${this.devices.length + 1}`;
        device.fake.data = {id: options.hostname ?? HOSTNAME};
        device.fake.store = {address: options.address ?? ADDRESS};
        for (const setting of driverManifest.settings ?? []) {
            device.fake.settings[setting.id] = setting.value;
        }
        Object.assign(device.fake.settings, options.settings);
        for (const capability of driverManifest.capabilities) {
            if (!options.without?.includes(capability)) {
                device.fake.capabilities.set(capability, null);
            }
        }
        driver.devices.push(device);
        this.devices.push(device);
        await device.onInit();
        return device;
    }

    /** Restart the app for one device: a new instance with the stored capability values, settings and store */
    async restartDevice(device: FakeDevice): Promise<FakeDevice> {
        await device.onUninit();
        const driver = device.driver as FakeDriver;
        const driverId = [...this.drivers].find(([, entry]) => entry === driver)?.[0];
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const DeviceClass = require(`../../drivers/${String(driverId)}/device`) as new () => FakeDevice;
        const restarted = new DeviceClass();
        restarted.homey = this.homey;
        restarted.driver = driver;
        restarted.fake = device.fake;
        driver.devices.splice(driver.devices.indexOf(device), 1, restarted);
        this.devices.splice(this.devices.indexOf(device), 1, restarted);
        for (const flow of this.flows) {
            if (flow.args.device === device) {
                flow.args.device = restarted;
            }
        }
        await restarted.onInit();
        return restarted;
    }

    /** Change settings the way Homey does: the device is told first, then the settings are stored */
    async changeSettings(device: FakeDevice, changes: Record<string, unknown>): Promise<void> {
        const oldSettings = {...device.fake.settings};
        const newSettings = {...oldSettings, ...changes};
        await device.onSettings({oldSettings, newSettings, changedKeys: Object.keys(changes)});
        device.fake.settings = newSettings;
    }

    async checkCondition(card: string, args: FlowArgs): Promise<boolean> {
        const listener = this.listeners.get(card);
        if (!listener) {
            throw new Error(`No run listener for ${card}`);
        }
        return listener(args, {});
    }

    startedFlows(card: string, args: FlowArgs = {}): { tokens: Record<string, unknown> }[] {
        return this.started.filter((flow) => flow.card === card
            && Object.entries(args).every(([key, value]) => flow.args[key] === value));
    }

    private findCard(type: 'triggers' | 'conditions', id: string) {
        const card = manifest.flow[type].find((entry) => entry.id === id);
        if (!card) {
            throw new Error(`Invalid Flow Card ID: ${id}`);
        }
        return card;
    }

    private getTriggerCard(id: string) {
        const card = this.findCard('triggers', id);
        return {
            registerRunListener: (listener: RunListener) => this.listeners.set(id, listener),
            trigger: async (device: FakeDevice, tokens: Record<string, unknown> = {}, state: FlowState = {}) => {
                for (const token of card.tokens ?? []) {
                    if (typeof tokens[token.name] !== token.type) {
                        throw new Error(`Invalid value for token ${token.name} of ${id}: ${String(tokens[token.name])}`);
                    }
                }
                this.triggered.push({card: id, tokens, state});
                const listener = this.listeners.get(id);
                for (const flow of this.flows) {
                    if (flow.card === id && flow.args.device === device && (!listener || await listener(flow.args, state))) {
                        this.started.push({card: id, args: flow.args, tokens});
                    }
                }
            },
        };
    }

    private checkCapabilityValue(id: string, value: unknown): void {
        const [baseId] = id.split('.');
        const builtIn: Record<string, { type: string; values?: { id: string }[] }> = {
            measure_power: {type: 'number'},
            meter_power: {type: 'number'},
        };
        const definition = manifest.capabilities[baseId] ?? builtIn[baseId];
        if (!definition) {
            throw new Error(`Unknown capability ${id}`);
        }
        if (value === null) {
            return;
        }
        if (definition.type === 'enum') {
            if (!definition.values?.some((entry) => entry.id === value)) {
                throw new Error(`Invalid enum value for ${id}: ${String(value)}`);
            }
        } else if (typeof value !== definition.type) {
            throw new Error(`Invalid value type for ${id}: ${typeof value}`);
        }
    }
}

/** A minimal pair session: records the views that are shown and the events sent to the view */
class FakePairSession {
    readonly views: string[] = [];
    readonly events: { event: string; data: unknown }[] = [];
    private readonly handlers = new Map<string, (data?: unknown) => Promise<unknown>>();

    setHandler(event: string, handler: (data?: unknown) => Promise<unknown>): this {
        this.handlers.set(event, handler);
        return this;
    }

    async showView(view: string): Promise<void> {
        this.views.push(view);
        await this.handlers.get('showView')?.(view);
    }

    async emit(event: string, data: unknown): Promise<void> {
        this.events.push({event, data});
    }

    /** What the pair view does: call a handler of the driver */
    async call(event: string, data?: unknown): Promise<unknown> {
        const handler = this.handlers.get(event);
        if (!handler) {
            throw new Error(`No handler for ${event}`);
        }
        return handler(data);
    }
}

let world: World;

const mockGet = jest.fn(async (url: string) => world.respond(new URL(url).hostname));
(RestClient as jest.MockedClass<typeof RestClient>).mockImplementation(() => ({get: mockGet}) as unknown as RestClient);

const seconds = (count: number) => jest.advanceTimersByTimeAsync(count * 1000);
const minutes = (count: number) => seconds(count * 60);

function errorsOf(...devices: FakeDevice[]): unknown[][] {
    return devices.flatMap((device) => device.errors);
}

beforeEach(() => {
    jest.useFakeTimers();
    // A whole multiple of every poll interval
    jest.setSystemTime(Date.UTC(2026, 10, 25, 7, 0, 0));
    world = new World();
    world.cics.set(ADDRESS, () => reading());
});

afterEach(async () => {
    await Promise.all(world.devices.map((device) => device.onUninit()));
    for (const address of [ADDRESS, NEW_ADDRESS]) {
        CicStatsCache.forget(address);
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('polling', () => {
    it('shows the values of the CiC on both devices', async () => {
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(0);

        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(44);
        expect(battery.getCapabilityValue('measure_heatbattery_temperature_top')).toBe(53.7);
        expect(battery.getCapabilityValue('measure_heatbattery_temperature_middle')).toBe(53.94);
        expect(battery.getCapabilityValue('measure_heatbattery_temperature_bottom')).toBe(43.81);
        expect(battery.getCapabilityValue('measure_alle_mode')).toBe('14');
        expect(battery.getCapabilityValue('alle_mode_number')).toBe(14);
        expect(battery.getCapabilityValue('measure_heatbattery_charging')).toBe(true);
        expect(battery.getCapabilityValue('measure_heatbattery_discharging')).toBe(false);
        expect(battery.getCapabilityValue('measure_heatbattery_boost')).toBe(false);
        expect(battery.getCapabilityValue('measure_heatbattery_antilegionella')).toBe(false);
        // Mode 14 does not use the element for hot water
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(false);
        expect(battery.getCapabilityValue('measure_power')).toBe(0);

        // The compressor in whole watts, and with the assumed standby power of 6 W in the power of the HeatCharger
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(618);
        expect(charger.getCapabilityValue('measure_power')).toBe(624);
        expect(charger.getCapabilityValue('measure_heatcharger_power.element_ch')).toBe(0);
        expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBe(false);
        expect(charger.getCapabilityValue('measure_heatcharger_temperature_inlet')).toBe(35.44);
        expect(charger.getCapabilityValue('measure_heatcharger_temperature_supply')).toBe(33.6);
        expect(charger.getCapabilityValue('measure_heatcharger_pressure')).toBe(2.1);

        // Every capability of both drivers has a value, the energy meters included
        for (const device of [battery, charger]) {
            const empty = [...device.fake.capabilities].filter(([, value]) => value === null);
            expect(empty).toEqual([]);
        }
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('asks the CiC once per interval for both devices together', async () => {
        await world.addDevice('quatt_heatbattery');
        await world.addDevice('quatt_heatcharger');
        await seconds(30);

        // One request at the start and one every 10 seconds
        expect(world.requests).toEqual([ADDRESS, ADDRESS, ADDRESS, ADDRESS]);
    });

    it('follows a changed update interval', async () => {
        const battery = await world.addDevice('quatt_heatbattery');
        await seconds(0);
        world.requests.length = 0;

        await world.changeSettings(battery, {updateInterval: 30});
        await seconds(60);

        // At 30 and 60 seconds (the poll right after the change reuses the reading of the start)
        expect(world.requests).toHaveLength(2);
    });

    it('stops polling when the device is removed', async () => {
        const battery = await world.addDevice('quatt_heatbattery');
        await seconds(0);
        await battery.onUninit();
        world.requests.length = 0;

        await minutes(5);
        expect(world.requests).toEqual([]);
    });

    it('starts the energy meters at 0 kWh, also before the first reading', async () => {
        world.cics.delete(ADDRESS);
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');

        expect(battery.getCapabilityValue('meter_power')).toBe(0);
        expect(charger.getCapabilityValue('meter_power')).toBe(0);
        expect(battery.getCapabilityValue('measure_power')).toBeNull();
        expect(charger.getCapabilityValue('measure_power')).toBeNull();
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('counts the element for hot water at the HeatBattery and follows a change of its power', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 4, compressorPower: 31}));
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(0);
        expect(battery.getCapabilityValue('measure_power')).toBe(1950);
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(true);
        // The HeatCharger counts its own part only: the compressor and the standby power
        expect(charger.getCapabilityValue('measure_power')).toBe(37);
        expect(charger.getCapabilityValue('measure_heatcharger_power.element_ch')).toBe(0);
        expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBe(false);

        await world.changeSettings(battery, {elementPower: 2500});
        await seconds(10);
        expect(battery.getCapabilityValue('measure_power')).toBe(2500);
        expect(charger.getCapabilityValue('measure_power')).toBe(37);

        // 1 hour at 2500 W, on top of the first 10 seconds (from 1950 W to 2500 W: 2225 W on average)
        await minutes(60);
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(2.5 + 0.00618, 4);
        // 1 hour and 10 seconds at 37 W
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.0371, 4);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('shows a mode that the app does not know as a number only', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 16}));
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(10);

        expect(battery.getCapabilityValue('measure_alle_mode')).toBeNull();
        expect(battery.getCapabilityValue('alle_mode_number')).toBe(16);
        expect(battery.getCapabilityValue('measure_heatbattery_charging')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBeNull();
        expect(battery.getCapabilityValue('measure_power')).toBe(0);
        expect(charger.getCapabilityValue('measure_power')).toBe(624);
        expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBeNull();
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('adds capabilities that were introduced after pairing', async () => {
        const charger = await world.addDevice('quatt_heatcharger', {without: ['measure_heatcharger_pressure']});
        await seconds(0);

        expect(charger.hasCapability('measure_heatcharger_pressure')).toBe(true);
        expect(charger.getCapabilityValue('measure_heatcharger_pressure')).toBe(2.1);
    });
});

describe('a charge of the HeatBattery', () => {
    it('starts the flows and counts the energy', async () => {
        jest.setSystemTime(BEFORE_THE_CHARGE);
        world.cics.set(ADDRESS, chargeReading);
        // 1900 W is the element power that was measured on the system of this charge
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, elementPower: 1900}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        world.flows.push(
            {card: 'heatbattery_mode_changed', args: {device: battery}},
            {card: 'heatbattery_shower_minutes_below', args: {device: battery, minutes: 25}},
            {card: 'heatbattery_shower_minutes_below', args: {device: battery, minutes: 23}},
            {card: 'heatbattery_shower_minutes_below', args: {device: battery, minutes: 20}},
            {card: 'heatbattery_discharging_changed', args: {device: battery, state: 'started'}},
            {card: 'heatcharger_charge_started', args: {device: charger}},
            {card: 'heatcharger_charge_completed', args: {device: charger}},
            {card: 'heatbattery_element_changed', args: {device: battery, state: 'on'}},
            {card: 'heatbattery_element_changed', args: {device: battery, state: 'off'}},
            {card: 'heatbattery_element_on_for', args: {device: battery, minutes: 5}},
            {card: 'heatbattery_element_on_for', args: {device: battery, minutes: 30}},
            {card: 'heatcharger_pressure_below', args: {device: charger, pressure: 1.2}},
            {card: 'heatcharger_pressure_below', args: {device: charger, pressure: 1}},
        );

        // Halfway, while the element is on (8:40 UTC)
        await minutes(51);
        expect(battery.getCapabilityValue('measure_alle_mode')).toBe('4');
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(true);
        expect(battery.getCapabilityValue('measure_power')).toBe(1900);
        // The compressor is off (30.8 W for the pump), plus the standby power of 6 W
        expect(charger.getCapabilityValue('measure_power')).toBe(37);
        expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBe(false);
        expect(await world.checkCondition('heatbattery_is_charging', {device: battery})).toBe(true);
        expect(await world.checkCondition('heatbattery_mode_is', {device: battery, mode: '4'})).toBe(true);
        expect(await world.checkCondition('heatbattery_element_is_on', {device: battery})).toBe(true);

        // Until after the charge (9:14 UTC)
        await minutes(34);

        expect(world.startedFlows('heatbattery_mode_changed').map((flow) => [flow.tokens.previous_mode, flow.tokens.mode].join(' > ')))
            .toEqual([
                'Rust > Voor- of napompen',
                'Voor- of napompen > Laden - normaal',
                'Laden - normaal > Voor- of napompen',
                'Voor- of napompen > Laden - element',
                'Laden - element > Voor- of napompen',
                'Voor- of napompen > Laden - normaal',
                'Laden - normaal > Voor- of napompen',
                'Voor- of napompen > Rust',
            ]);
        // Hot water was used at the start: the shower minutes went from 26 to 24 to 22
        expect(world.startedFlows('heatbattery_shower_minutes_below', {minutes: 25}).map((flow) => flow.tokens))
            .toEqual([{shower_minutes: 24}]);
        expect(world.startedFlows('heatbattery_shower_minutes_below', {minutes: 23}).map((flow) => flow.tokens))
            .toEqual([{shower_minutes: 22}]);
        expect(world.startedFlows('heatbattery_shower_minutes_below', {minutes: 20})).toEqual([]);
        expect(world.startedFlows('heatbattery_discharging_changed')).toEqual([]);

        // 24 in the reading just before the charge and 22 in its first charging reading: the card has the 24
        // that the card "charge finished" reports as the shower minutes at the start
        expect(world.startedFlows('heatcharger_charge_started').map((flow) => flow.tokens))
            .toEqual([{mode: 'Laden - normaal', shower_minutes: 24}]);
        expect(world.startedFlows('heatbattery_element_changed', {state: 'on'})).toHaveLength(1);
        expect(world.startedFlows('heatbattery_element_changed', {state: 'off'})).toHaveLength(1);
        expect(world.startedFlows('heatbattery_element_on_for', {minutes: 5})).toHaveLength(1);
        expect(world.startedFlows('heatbattery_element_on_for', {minutes: 30})).toEqual([]);
        // The pressure dropped from 1.5 to 1.1 bar and stayed there: one start, a minute after the drop
        expect(world.startedFlows('heatcharger_pressure_below', {pressure: 1.2}).map((flow) => flow.tokens))
            .toEqual([{pressure: 1.1}]);
        expect(world.startedFlows('heatcharger_pressure_below', {pressure: 1})).toEqual([]);

        const completed = world.startedFlows('heatcharger_charge_completed');
        expect(completed).toHaveLength(1);
        expect(completed[0].tokens).toEqual({
            duration: 77,
            compressor_kwh: expect.closeTo(0.775, 3),
            element_minutes: 9,
            element_kwh: expect.closeTo(0.285, 3),
            total_kwh: expect.closeTo(1.06, 3),
            shower_minutes_start: 24,
            shower_minutes_end: 47,
            modes: '2, 4, 2',
            heat_kwh: 0,
        });
        // The energy meter of the HeatCharger counts every reading, so also the minutes of pumping before and after
        // the charge: 0.7794 kWh of the compressor, plus 85 minutes of standby power at 6 W (0.0085 kWh)
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.7879, 4);
        // The element is counted at the HeatBattery: 9 minutes at 1900 W
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.285, 4);

        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(47);
        expect(await world.checkCondition('heatbattery_is_charging', {device: battery})).toBe(false);
        expect(await world.checkCondition('heatbattery_mode_is', {device: battery, mode: '0'})).toBe(true);
        expect(await world.checkCondition('heatbattery_shower_minutes_compare', {device: battery, minutes: 40})).toBe(true);
        expect(await world.checkCondition('heatbattery_shower_minutes_compare', {device: battery, minutes: 47})).toBe(false);
        expect(await world.checkCondition('heatbattery_element_is_on', {device: battery})).toBe(false);
        expect(await world.checkCondition('heatcharger_pressure_compare', {device: charger, pressure: 1})).toBe(true);
        expect(await world.checkCondition('heatcharger_pressure_compare', {device: charger, pressure: 1.1})).toBe(false);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('reports the boost of 17 November with the element on all the time', async () => {
        jest.setSystemTime(BEFORE_THE_BOOST);
        world.cics.set(ADDRESS, boostReading);
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: 'xl'}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        world.flows.push(
            {card: 'heatbattery_mode_changed', args: {device: battery}},
            {card: 'heatcharger_charge_started', args: {device: charger}},
            {card: 'heatcharger_charge_completed', args: {device: charger}},
            {card: 'heatbattery_element_changed', args: {device: battery, state: 'on'}},
            {card: 'heatbattery_element_changed', args: {device: battery, state: 'off'}},
            {card: 'heatbattery_element_on_for', args: {device: battery, minutes: 28}},
            {card: 'heatbattery_element_on_for', args: {device: battery, minutes: 29}},
        );

        // Halfway (14:15 UTC): the compressor at 783 W at the HeatCharger, the element at the HeatBattery
        await minutes(17);
        expect(battery.getCapabilityValue('measure_alle_mode')).toBe('3');
        expect(battery.getCapabilityValue('measure_heatbattery_boost')).toBe(true);
        expect(battery.getCapabilityValue('measure_heatbattery_charging')).toBe(true);
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(true);
        // The default power of the element: this HeatBattery has no other power set
        expect(battery.getCapabilityValue('measure_power')).toBe(1950);
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(783);
        // With the standby power of 6 W
        expect(charger.getCapabilityValue('measure_power')).toBe(789);

        // Until after the boost (14:35 UTC)
        await minutes(20);
        expect(world.startedFlows('heatbattery_mode_changed').map((flow) => [flow.tokens.previous_mode, flow.tokens.mode].join(' > ')))
            .toEqual(['Rust > Voor- of napompen', 'Voor- of napompen > Laden - boost', 'Laden - boost > Voor- of napompen', 'Voor- of napompen > Rust']);
        expect(world.startedFlows('heatcharger_charge_started').map((flow) => flow.tokens))
            .toEqual([{mode: 'Laden - boost', shower_minutes: 43}]);
        expect(world.startedFlows('heatbattery_element_changed', {state: 'on'})).toHaveLength(1);
        expect(world.startedFlows('heatbattery_element_changed', {state: 'off'})).toHaveLength(1);
        // 29 readings with the element on, so the 28th minute is the last one that is reached
        expect(world.startedFlows('heatbattery_element_on_for', {minutes: 28})).toHaveLength(1);
        expect(world.startedFlows('heatbattery_element_on_for', {minutes: 29})).toEqual([]);

        expect(world.startedFlows('heatcharger_charge_completed').map((flow) => flow.tokens)).toEqual([{
            duration: 28,
            compressor_kwh: expect.closeTo(0.362, 3),
            element_minutes: 29,
            // 29 minutes at 1950 W is 0.9425 kWh; the card has three decimals
            element_kwh: expect.closeTo(0.943, 3),
            // 0.3623 + 0.9425 kWh
            total_kwh: expect.closeTo(1.305, 3),
            shower_minutes_start: 43,
            shower_minutes_end: 50,
            modes: '3',
            // From an average of 51.94 to 57.83 degrees in 282 liters
            heat_kwh: 1.93,
        }]);
        // 0.3681 kWh of the compressor and 37 minutes of standby power at the HeatCharger
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.3718, 4);
        // 29 minutes at 1950 W at the HeatBattery
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.9425, 4);
        expect(battery.getCapabilityValue('measure_heatbattery_boost')).toBe(false);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('gives the card "charge started" the same shower minutes as the start in the card "charge finished"', async () => {
        // Hot water is used while the charge starts, so the shower minutes drop with every reading
        // (the readings of the charge of 28 November 2026: 42, 36 and 33)
        let current = reading({mode: 0, showerMinutes: 42});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger');
        world.flows.push(
            {card: 'heatcharger_charge_started', args: {device: charger}},
            {card: 'heatcharger_charge_completed', args: {device: charger}},
        );
        await seconds(10);
        current = reading({mode: 1, showerMinutes: 36});
        await seconds(10);
        expect(world.startedFlows('heatcharger_charge_started')).toEqual([]);
        current = reading({mode: 2, showerMinutes: 33});
        await seconds(10);
        expect(world.startedFlows('heatcharger_charge_started').map((flow) => flow.tokens))
            .toEqual([{mode: 'Laden - normaal', shower_minutes: 36}]);

        current = reading({mode: 2, showerMinutes: 31});
        await minutes(5);
        current = reading({mode: 0, showerMinutes: 40});
        await minutes(4);
        const completed = world.startedFlows('heatcharger_charge_completed');
        expect(completed).toHaveLength(1);
        expect(completed[0].tokens.shower_minutes_start).toBe(36);
        expect(completed[0].tokens.shower_minutes_end).toBe(40);
        // Still one start
        expect(world.startedFlows('heatcharger_charge_started')).toHaveLength(1);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('passes 0 to the card "charge started" when the shower minutes are unknown', async () => {
        const withoutShowerMinutes = (mode: number): CicStats => {
            const stats = reading({mode});
            return {...stats, hb: {...stats.hb, showerMinutes: null}} as unknown as CicStats;
        };
        let current = withoutShowerMinutes(0);
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger');
        world.flows.push({card: 'heatcharger_charge_started', args: {device: charger}});
        await seconds(10);
        current = withoutShowerMinutes(2);
        await seconds(10);

        expect(world.startedFlows('heatcharger_charge_started').map((flow) => flow.tokens))
            .toEqual([{mode: 'Laden - normaal', shower_minutes: 0}]);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('starts the anti-legionella and discharging flows', async () => {
        let current = reading({mode: 0});
        world.cics.set(ADDRESS, () => current);
        const battery = await world.addDevice('quatt_heatbattery');
        for (const state of ['started', 'stopped']) {
            world.flows.push(
                {card: 'heatbattery_antilegionella_changed', args: {device: battery, state}},
                {card: 'heatbattery_discharging_changed', args: {device: battery, state}},
            );
        }
        await seconds(10);

        current = reading({mode: 2, antilegionella: true});
        await seconds(10);
        current = reading({mode: 8});
        await seconds(10);
        current = reading({mode: 0});
        await seconds(10);

        for (const card of ['heatbattery_antilegionella_changed', 'heatbattery_discharging_changed']) {
            expect(world.startedFlows(card, {state: 'started'})).toHaveLength(1);
            expect(world.startedFlows(card, {state: 'stopped'})).toHaveLength(1);
        }
        expect(errorsOf(battery)).toEqual([]);
    });
});

describe('connection to the CiC', () => {
    /** A network scan that finds nothing. Like a real scan, it takes a few seconds. */
    function mockEmptyNetworkScan() {
        return jest.spyOn(QuattLocator.prototype, 'findQuattByHostname')
            .mockImplementation(() => new Promise((resolve) => {
                setTimeout(() => resolve(null), 3000);
            }));
    }

    it('becomes unavailable after three failed polls and available again when the CiC is back', async () => {
        const scan = mockEmptyNetworkScan();
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(0);

        world.cics.delete(ADDRESS);
        await seconds(20);
        expect(battery.getAvailable()).toBe(true);
        await seconds(10);
        expect(battery.getAvailable()).toBe(false);
        expect(charger.getAvailable()).toBe(false);
        expect(battery.fake.unavailableMessage).toBe('error.unableToConnectToDevice');

        // Both devices look for the CiC, with one network scan together and not more than once per 10 minutes
        await minutes(5);
        expect(scan).toHaveBeenCalledTimes(1);
        expect(scan).toHaveBeenCalledWith('192.168.1.2:80', HOSTNAME);
        await minutes(6);
        expect(scan).toHaveBeenCalledTimes(2);

        world.cics.set(ADDRESS, () => reading({showerMinutes: 30}));
        await seconds(10);
        expect(battery.getAvailable()).toBe(true);
        expect(charger.getAvailable()).toBe(true);
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(30);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('does not count energy over the time that the CiC was unreachable', async () => {
        mockEmptyNetworkScan();
        world.cics.set(ADDRESS, () => reading({mode: 2, compressorPower: 600}));
        const charger = await world.addDevice('quatt_heatcharger', {settings: {standbyPower: 0}});
        await minutes(10);
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.1, 3);

        world.cics.delete(ADDRESS);
        await minutes(30);
        world.cics.set(ADDRESS, () => reading({mode: 2, compressorPower: 600}));
        await minutes(10);

        // 20 minutes at 600 W, the 30 minutes without readings are left out
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.2, 2);
    });

    it('follows the CiC to the address that another device of the same CiC uses', async () => {
        const scan = mockEmptyNetworkScan();
        world.cics.delete(ADDRESS);
        world.cics.set(NEW_ADDRESS, () => reading());
        await world.addDevice('quatt_heatbattery', {address: NEW_ADDRESS});
        const charger = await world.addDevice('quatt_heatcharger');

        // The polls at 0 and 10 seconds fail, the third failure at 20 seconds makes it look for the CiC
        await seconds(10);
        expect(charger.fake.store.address).toBe(ADDRESS);
        await seconds(10);
        expect(charger.fake.store.address).toBe(NEW_ADDRESS);
        expect(charger.getCapabilityValue('measure_power')).toBeNull();

        // The next poll reads the CiC at its new address
        await seconds(10);
        expect(charger.getCapabilityValue('measure_power')).toBe(624);
        // It was found without a network scan, and the device never became unavailable
        expect(scan).not.toHaveBeenCalled();
        expect(charger.getAvailable()).toBe(true);
        expect(charger.logs.map(([message]) => message)).not.toContain('error.unableToConnectToDevice');
        expect(errorsOf(charger)).toEqual([]);
    });

    it('finds the CiC with a network scan when its address changed', async () => {
        jest.spyOn(QuattLocator.prototype, 'findQuattByHostname')
            .mockResolvedValue({ip: NEW_ADDRESS, hostname: HOSTNAME});
        const battery = await world.addDevice('quatt_heatbattery');
        await seconds(0);

        world.cics.delete(ADDRESS);
        world.cics.set(NEW_ADDRESS, () => reading({showerMinutes: 12}));
        await seconds(40);

        expect(battery.fake.store.address).toBe(NEW_ADDRESS);
        expect(battery.getAvailable()).toBe(true);
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(12);
    });

    it('does not look for the CiC when the user entered an IP address', async () => {
        const scan = mockEmptyNetworkScan();
        world.cics.set(NEW_ADDRESS, () => reading());
        const battery = await world.addDevice('quatt_heatbattery', {settings: {ipAddress: NEW_ADDRESS}});
        await seconds(0);
        expect(world.requests).toEqual([NEW_ADDRESS]);

        world.cics.delete(NEW_ADDRESS);
        await minutes(1);
        expect(battery.getAvailable()).toBe(false);
        expect(scan).not.toHaveBeenCalled();
    });

    it('is unavailable on a CiC without All-Electric data', async () => {
        mockEmptyNetworkScan();
        world.cics.set(ADDRESS, hybridReading);
        const battery = await world.addDevice('quatt_heatbattery');
        await seconds(30);

        expect(battery.getAvailable()).toBe(false);
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBeNull();
    });

    it('stays available when a reading cannot be processed', async () => {
        const battery = await world.addDevice('quatt_heatbattery');
        jest.spyOn(battery as unknown as { handleStats(): Promise<void> }, 'handleStats')
            .mockRejectedValue(new Error('processing failed'));
        await minutes(1);

        expect(battery.getAvailable()).toBe(true);
        expect(battery.errors.length).toBeGreaterThan(0);
        expect(battery.errors[0][0]).toBe('Could not process the CiC data');
    });
});

describe('pairing', () => {
    async function startPairing(driverId: string): Promise<FakePairSession> {
        const driver = await world.addDriver(driverId);
        const session = new FakePairSession();
        await driver.onPair(session as unknown as PairSession);
        return session;
    }

    it('offers the device of an All-Electric CiC that is found on the network', async () => {
        jest.spyOn(QuattLocator.prototype, 'quattDeviceNetworkScan').mockResolvedValue({ip: ADDRESS, hostname: HOSTNAME});

        const battery = await startPairing('quatt_heatbattery');
        expect(await battery.call('list_devices'))
            .toEqual([{name: 'Quatt HeatBattery', data: {id: HOSTNAME}, store: {address: ADDRESS}}]);
        expect(battery.views).toEqual([]);

        const charger = await startPairing('quatt_heatcharger');
        expect(await charger.call('list_devices'))
            .toEqual([{name: 'Quatt HeatCharger', data: {id: HOSTNAME}, store: {address: ADDRESS}}]);
    });

    it('asks for the IP address when no All-Electric CiC is found', async () => {
        const scan = jest.spyOn(QuattLocator.prototype, 'quattDeviceNetworkScan');

        scan.mockRejectedValue(new Error('No Quatt device found on the local network'));
        const nothingFound = await startPairing('quatt_heatbattery');
        expect(await nothingFound.call('list_devices')).toBeUndefined();
        expect(nothingFound.views).toEqual(['manual_pair']);

        world.cics.set(ADDRESS, hybridReading);
        scan.mockResolvedValue({ip: ADDRESS, hostname: HOSTNAME});
        const hybridFound = await startPairing('quatt_heatbattery');
        expect(await hybridFound.call('list_devices')).toBeUndefined();
        expect(hybridFound.views).toEqual(['manual_pair']);
    });

    it('pairs with a manually entered IP address', async () => {
        jest.spyOn(QuattLocator.prototype, 'quattDeviceNetworkScan').mockRejectedValue(new Error('Nothing found'));
        const session = await startPairing('quatt_heatcharger');
        await session.call('list_devices');

        expect(await session.call('manual_pair', {ipAddress: ` ${ADDRESS} `})).toBeUndefined();
        expect(session.views).toEqual(['manual_pair', 'list_devices']);
        expect(await session.call('list_devices'))
            .toEqual([{name: 'Quatt HeatCharger', data: {id: HOSTNAME}, store: {address: ADDRESS}}]);
    });

    it('explains why a manually entered IP address is refused, and accepts a correct one afterwards', async () => {
        jest.spyOn(QuattLocator.prototype, 'quattDeviceNetworkScan').mockRejectedValue(new Error('Nothing found'));
        world.cics.set(NEW_ADDRESS, hybridReading);
        const session = await startPairing('quatt_heatbattery');
        const driver = await world.addDriver('quatt_heatbattery');

        // Nothing answers at this address
        expect(await session.call('manual_pair', {ipAddress: '192.168.1.50'})).toBe(false);
        expect(session.events).toEqual([{event: 'deviceError', data: 'pair.error_notAQuattDevice'}]);
        expect(driver.errors).toHaveLength(1);

        // A Quatt CiC, but not an All-Electric
        expect(await session.call('manual_pair', {ipAddress: NEW_ADDRESS})).toBe(false);
        expect(session.events[1]).toEqual({event: 'deviceError', data: 'pair.error_notAllElectric'});
        expect(session.views).toEqual(['error', 'error']);

        await session.call('manual_pair', {ipAddress: ADDRESS});
        expect(await session.call('list_devices'))
            .toEqual([{name: 'Quatt HeatBattery', data: {id: HOSTNAME}, store: {address: ADDRESS}}]);
    });
});

describe('size of the HeatBattery', () => {
    /** Run the charge of 25 November and return the heat that the flow card reported */
    async function heatOfTheCharge(charger: FakeDevice): Promise<unknown[]> {
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(85);
        return world.startedFlows('heatcharger_charge_completed', {device: charger}).map((flow) => flow.tokens.heat_kwh);
    }

    beforeEach(() => {
        jest.setSystemTime(BEFORE_THE_CHARGE);
        world.cics.set(ADDRESS, chargeReading);
    });

    it('is a setting of the HeatBattery with the three sizes of Quatt', () => {
        const setting = driverManifest('quatt_heatbattery').settings?.find((entry) => entry.id === 'heatBatterySize');
        expect(setting?.type).toBe('dropdown');
        expect(setting?.value).toBe('unknown');
        expect(setting?.values?.map((value) => value.id)).toEqual(['unknown', 'm', 'l', 'xl']);
        // The labels show the liters that the app calculates with
        for (const [size, liters] of Object.entries(HEAT_BATTERY_LITERS)) {
            expect(setting?.values?.find((value) => value.id === size)?.label).toEqual({
                en: `${size.toUpperCase()} (${liters} liters)`,
                nl: `${size.toUpperCase()} (${liters} liter)`,
            });
        }
        // The HeatCharger has no volume setting of its own
        expect(driverManifest('quatt_heatcharger').settings?.map((entry) => entry.id))
            .toEqual(['ipAddress', 'updateInterval', 'chElementPower', 'standbyPower', 'chargeEndMinutes']);
        expect(driverManifest('quatt_heatbattery').settings?.map((entry) => entry.id))
            .toEqual(['heatBatterySize', 'elementPower', 'ipAddress', 'updateInterval']);
    });

    it('names the heat of a charge the increase in stored heat, under the token name that existing flows use', () => {
        const card = manifest.flow.triggers.find((entry) => entry.id === 'heatcharger_charge_completed');
        expect(card?.tokens?.map((token) => token.name)).toEqual([
            'duration', 'compressor_kwh', 'element_minutes', 'element_kwh', 'total_kwh',
            'shower_minutes_start', 'shower_minutes_end', 'modes', 'heat_kwh',
        ]);
        // It is what the HeatBattery gained, not what the HeatCharger delivered
        expect(card?.tokens?.find((token) => token.name === 'heat_kwh')?.title)
            .toEqual({en: 'Increase in stored heat (kWh)', nl: 'Toename opgeslagen warmte (kWh)'});
        // The total of this one charge, not to be confused with the energy meter "Total" of the HeatCharger
        expect(card?.tokens?.find((token) => token.name === 'total_kwh')?.title)
            .toEqual({en: 'Charge total (kWh)', nl: 'Totaal laadbeurt (kWh)'});
        // The card "charge started" has the same two tokens as before
        const started = manifest.flow.triggers.find((entry) => entry.id === 'heatcharger_charge_started');
        expect(started?.tokens?.map((token) => token.name)).toEqual(['mode', 'shower_minutes']);
    });

    it.each([['m', 1.8], ['l', 2.29], ['xl', 3.45]])('gives the heat of a charge for size %s', async (size, heat) => {
        await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: size}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

        // A rise of 10.53 K: 10.53 * liters * 1.163 Wh/(L*K)
        expect(await heatOfTheCharge(charger)).toEqual([heat]);
        expect(errorsOf(...world.devices)).toEqual([]);
    });

    it.each([
        ['the size has not been set', 'unknown'],
        ['the setting is missing', undefined],
        ['the size is one that the app does not know', 'xxl'],
        ['the size is in capitals', 'XL'],
        ['the setting holds a number of liters', 282],
        ['the setting is empty', ''],
    ])('gives no heat when %s', async (_reason, heatBatterySize) => {
        await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

        expect(await heatOfTheCharge(charger)).toEqual([0]);
        expect(errorsOf(...world.devices)).toEqual([]);
    });

    it('gives no heat when the HeatBattery has not been added', async () => {
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

        expect(await heatOfTheCharge(charger)).toEqual([0]);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('gives no heat when the HeatBattery was removed', async () => {
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: 'xl'}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        await minutes(10);
        // What Homey does when the user deletes a device
        await battery.onUninit();
        const driver = battery.driver as FakeDriver;
        driver.devices.splice(driver.devices.indexOf(battery), 1);

        expect(await heatOfTheCharge(charger)).toEqual([0]);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('gives no heat when the only HeatBattery belongs to another CiC', async () => {
        world.cics.set(NEW_ADDRESS, chargeReading);
        await world.addDevice('quatt_heatbattery', {
            hostname: OTHER_HOSTNAME, address: NEW_ADDRESS, settings: {updateInterval: 60, heatBatterySize: 'xl'},
        });
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

        expect(await heatOfTheCharge(charger)).toEqual([0]);
    });

    it('uses the HeatBattery of its own CiC when there are two systems', async () => {
        world.cics.set(NEW_ADDRESS, chargeReading);
        await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: 'xl'}});
        await world.addDevice('quatt_heatbattery', {
            hostname: OTHER_HOSTNAME, address: NEW_ADDRESS, settings: {updateInterval: 60, heatBatterySize: 'm'},
        });
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        const otherCharger = await world.addDevice('quatt_heatcharger', {
            hostname: OTHER_HOSTNAME, address: NEW_ADDRESS, settings: {updateInterval: 60},
        });
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: otherCharger}});

        expect(await heatOfTheCharge(charger)).toEqual([3.45]);
        expect(world.startedFlows('heatcharger_charge_completed', {device: otherCharger}).map((flow) => flow.tokens.heat_kwh))
            .toEqual([1.8]);
        expect(errorsOf(...world.devices)).toEqual([]);
    });

    it('uses the size that is set when the charge ends', async () => {
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        await minutes(40);
        await world.changeSettings(battery, {heatBatterySize: 'l'});

        // 40 of the 85 minutes have passed
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(45);
        expect(world.startedFlows('heatcharger_charge_completed').map((flow) => flow.tokens.heat_kwh)).toEqual([2.29]);
        // Choosing a size does not disturb the polling of the HeatBattery
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(47);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('finds a HeatBattery that is added while the charge is running', async () => {
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(40);
        await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: 'xl'}});
        await minutes(45);

        expect(world.startedFlows('heatcharger_charge_completed').map((flow) => flow.tokens.heat_kwh)).toEqual([3.45]);
    });

    it('still reports the charge when the size cannot be read', async () => {
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: 'xl'}});
        jest.spyOn(battery as unknown as { getSetting(key: string): unknown }, 'getSetting').mockImplementation(() => {
            throw new Error('The device is not ready');
        });
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

        expect(await heatOfTheCharge(charger)).toEqual([0]);
        expect(charger.logs.map(([message]) => message)).toContain('Could not read the size of the HeatBattery');
        expect(errorsOf(charger)).toEqual([]);
    });

    it('gives a negative heat when the HeatBattery cooled down during the charge', async () => {
        // Hot water is used faster than the HeatCharger can charge
        let current = reading({mode: 0, topTemperature: 55, middleTemperature: 50, bottomTemperature: 45});
        world.cics.set(ADDRESS, () => current);
        await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, heatBatterySize: 'xl'}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(1);
        current = reading({mode: 2, topTemperature: 52, middleTemperature: 44, bottomTemperature: 30});
        await minutes(5);
        current = reading({mode: 0, topTemperature: 52, middleTemperature: 44, bottomTemperature: 30});
        await minutes(5);

        // From an average of 50 to 42 degrees: -8 K * 282 L * 1.163 Wh/(L*K)
        expect(world.startedFlows('heatcharger_charge_completed').map((flow) => flow.tokens.heat_kwh)).toEqual([-2.62]);
    });
});

describe('power of the two elements', () => {
    /** Run the charge of 25 November and return the tokens of the flow card "charge finished" */
    async function tokensOfTheCharge(charger: FakeDevice, during: () => Promise<void> = async () => undefined) {
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(30);
        await during();
        await minutes(55);
        const [{tokens}] = world.startedFlows('heatcharger_charge_completed', {device: charger});
        return tokens;
    }

    it('is 1950 W for the element for hot water and 2000 W for the backup heater, unless another power is set', async () => {
        expect(driverManifest('quatt_heatbattery').settings?.find((entry) => entry.id === 'elementPower'))
            .toMatchObject({type: 'number', value: 1950, min: 0, max: 6000});
        expect(driverManifest('quatt_heatcharger').settings?.find((entry) => entry.id === 'chElementPower'))
            .toMatchObject({type: 'number', value: 2000, min: 0, max: 6000});
        // The element for hot water is a setting of the HeatBattery, not of the HeatCharger
        expect(driverManifest('quatt_heatcharger').settings?.find((entry) => entry.id === 'elementPower')).toBeUndefined();

        // Mode 4 uses the element for hot water. Also when the setting is missing or invalid
        world.cics.set(ADDRESS, () => reading({mode: 4, compressorPower: 0}));
        for (const elementPower of [1950, undefined, null, '', ' ', 'abc', -5, NaN, true]) {
            const battery = await world.addDevice('quatt_heatbattery', {settings: {elementPower}});
            await seconds(0);
            expect(battery.getCapabilityValue('measure_power')).toBe(1950);
        }
        // Mode 7 uses the backup heater for central heating
        world.cics.set(NEW_ADDRESS, () => reading({mode: 7, compressorPower: 0}));
        for (const chElementPower of [2000, undefined, null, '', ' ', 'abc', -5, NaN, true]) {
            const charger = await world.addDevice('quatt_heatcharger', {
                address: NEW_ADDRESS, hostname: OTHER_HOSTNAME, settings: {chElementPower, standbyPower: 0},
            });
            await seconds(0);
            expect(charger.getCapabilityValue('measure_heatcharger_power.element_ch')).toBe(2000);
            expect(charger.getCapabilityValue('measure_power')).toBe(2000);
        }
    });

    it.each([[0, 0], [1900, 1900], [6000, 6000], ['1800', 1800], [1895.6, 1896]])(
        'counts a setting of %p for the element of the HeatBattery as %p W', async (elementPower, watts) => {
            world.cics.set(ADDRESS, () => reading({mode: 4, compressorPower: 100}));
            const battery = await world.addDevice('quatt_heatbattery', {settings: {elementPower}});
            const charger = await world.addDevice('quatt_heatcharger');
            await seconds(0);

            expect(battery.getCapabilityValue('measure_power')).toBe(watts);
            // The element is on, also when its power is set to 0
            expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(true);
            // Nothing of it is counted at the HeatCharger: the compressor and the standby power of 6 W
            expect(charger.getCapabilityValue('measure_power')).toBe(106);
            expect(errorsOf(battery, charger)).toEqual([]);
        },
    );

    it.each([[0, 0], [1900, 1900], ['2100', 2100]])(
        'counts a setting of %p for the backup heater for central heating as %p W', async (chElementPower, watts) => {
            world.cics.set(ADDRESS, () => reading({mode: 6, compressorPower: 100}));
            const battery = await world.addDevice('quatt_heatbattery');
            const charger = await world.addDevice('quatt_heatcharger', {settings: {chElementPower}});
            await seconds(0);

            expect(charger.getCapabilityValue('measure_heatcharger_power.element_ch')).toBe(watts);
            expect(charger.getCapabilityValue('measure_power')).toBe(100 + watts + 6);
            // The heater is on, also when its power is set to 0
            expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBe(true);
            // It is not the element of the HeatBattery
            expect(battery.getCapabilityValue('measure_power')).toBe(0);
            expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(false);
            expect(errorsOf(battery, charger)).toEqual([]);
        },
    );

    it('counts the backup heater for central heating at the HeatCharger, without a charge', async () => {
        // Mode 7: the heater heats the central heating, the HeatBattery is not charging
        world.cics.set(ADDRESS, () => reading({mode: 7, compressorPower: 0}));
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60, standbyPower: 0}});
        await minutes(300);

        // 5 hours at 2000 W
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(10, 3);
        expect(battery.getCapabilityValue('meter_power')).toBe(0);
        expect(world.triggered.map((entry) => entry.card)).toEqual([]);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    describe('in the charge of 25 November, with 9 minutes of element', () => {
        beforeEach(() => {
            jest.setSystemTime(BEFORE_THE_CHARGE);
            world.cics.set(ADDRESS, chargeReading);
        });

        it('counts 0.285 kWh with the 1900 W that is set at the HeatBattery, on the meter of the HeatBattery', async () => {
            const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, elementPower: 1900}});
            const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
            const tokens = await tokensOfTheCharge(charger);

            expect(tokens.element_minutes).toBe(9);
            expect(tokens.element_kwh).toBeCloseTo(0.285, 3);
            expect(tokens.compressor_kwh).toBeCloseTo(0.775, 3);
            expect(tokens.total_kwh).toBeCloseTo(1.06, 3);
            // The same 0.285 kWh is on the energy meter of the HeatBattery, and not on that of the HeatCharger
            expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.285, 4);
            expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.7879, 4);
            expect(errorsOf(battery, charger)).toEqual([]);
        });

        it('counts with the default of 1950 W when the HeatBattery has not been added', async () => {
            const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
            const tokens = await tokensOfTheCharge(charger);

            expect(tokens.element_minutes).toBe(9);
            // 9 minutes at 1950 W is 0.2925 kWh; the card has three decimals
            expect(tokens.element_kwh).toBeCloseTo(0.293, 3);
            expect(tokens.compressor_kwh).toBeCloseTo(0.775, 3);
            // The total is the two numbers of the card added up: 0.775 + 0.293 kWh.
            // The values before rounding (0.7747 + 0.2925 kWh) would give 1.067.
            expect(tokens.total_kwh).toBeCloseTo(1.068, 3);
            // The element is not on the energy meter of the HeatCharger
            expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.7879, 4);
            expect(errorsOf(charger)).toEqual([]);
        });

        it('counts with the default of 1950 W when the only HeatBattery belongs to another CiC', async () => {
            world.cics.set(NEW_ADDRESS, () => reading());
            await world.addDevice('quatt_heatbattery', {
                hostname: OTHER_HOSTNAME, address: NEW_ADDRESS, settings: {updateInterval: 60, elementPower: 1900},
            });
            const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

            // Not the 1900 W (0.285 kWh) of the HeatBattery of the other CiC
            expect((await tokensOfTheCharge(charger)).element_kwh).toBeCloseTo(0.293, 3);
        });

        it('uses the element power of its own HeatBattery when there are two systems', async () => {
            world.cics.set(NEW_ADDRESS, () => reading());
            await world.addDevice('quatt_heatbattery', {
                hostname: OTHER_HOSTNAME, address: NEW_ADDRESS, settings: {updateInterval: 60, elementPower: 3000},
            });
            await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, elementPower: 1900}});
            const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});

            expect((await tokensOfTheCharge(charger)).element_kwh).toBeCloseTo(0.285, 3);
        });

        it('uses the element power that is set when the charge ends', async () => {
            const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, elementPower: 1900}});
            const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
            // Changed at 8:19 UTC, before the element comes on
            const tokens = await tokensOfTheCharge(charger, () => world.changeSettings(battery, {elementPower: 2200}));

            // 9 minutes at 2200 W
            expect(tokens.element_kwh).toBeCloseTo(0.33, 3);
            expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.33, 4);
        });

        it('still reports the charge when the element power of the HeatBattery cannot be read', async () => {
            const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, elementPower: 1900}});
            const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
            jest.spyOn(battery as unknown as { getSetting(key: string): unknown }, 'getSetting').mockImplementation(() => {
                throw new Error('settings are not available');
            });
            const tokens = await tokensOfTheCharge(charger);

            expect(tokens.element_minutes).toBe(9);
            // With the default of 1950 W, not the 1900 W that could not be read
            expect(tokens.element_kwh).toBeCloseTo(0.293, 3);
            expect(tokens.heat_kwh).toBe(0);
        });
    });
});

describe('explanation of the element power', () => {
    it('fits in a few lines on a phone and leaves the story behind the default to the README', () => {
        const hint = driverManifest('quatt_heatbattery').settings?.find((entry) => entry.id === 'elementPower')?.hint;
        for (const text of [hint?.en ?? '', hint?.nl ?? '']) {
            // What it is, that it is a calculation, and what to do
            expect(text).toMatch(/CiC/);
            expect(text).toMatch(/not a measurement|geen meting/);
            expect(text).toMatch(/P1/);
            // No numbers that go out of date when the default changes
            expect(text).not.toMatch(/\d{4}/);
            expect(text.length).toBeLessThan(400);
        }
    });
});

describe('standby power of the HeatCharger', () => {
    it('is a setting with an assumption of 6 W, and says so', () => {
        const setting = driverManifest('quatt_heatcharger').settings?.find((entry) => entry.id === 'standbyPower');
        expect(setting).toMatchObject({type: 'number', value: 6, min: 0, max: 100});
        expect(setting?.label).toEqual({en: 'Standby power', nl: 'Verbruik in rust'});
        expect(setting?.hint?.en).toMatch(/assumption, not a measurement/i);
        expect(setting?.hint?.nl).toMatch(/aanname, geen meting/i);
    });

    it('is counted at rest and on top of the compressor', async () => {
        let current = reading({mode: 0, compressorPower: 0});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(0);
        // The CiC reports exactly 0 W at rest
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(0);
        expect(charger.getCapabilityValue('measure_power')).toBe(6);

        current = reading({mode: 2, compressorPower: 600});
        await seconds(10);
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(600);
        expect(charger.getCapabilityValue('measure_power')).toBe(606);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('adds 0.144 kWh per day to the energy meter at rest', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 0, compressorPower: 0}));
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        await minutes(24 * 60);

        // 6 W for 24 hours
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.144, 5);
    });

    it.each([
        [0, 0, 0], [10, 10, 0.01], ['5.9', 6, 0.0059], [100, 100, 0.1],
        // A missing or invalid setting counts as the default of 6 W
        [undefined, 6, 0.006], [null, 6, 0.006], ['', 6, 0.006], ['abc', 6, 0.006], [-3, 6, 0.006],
    ])('counts a setting of %p as %p W', async (standbyPower, watts, kwhPerHour) => {
        world.cics.set(ADDRESS, () => reading({mode: 0, compressorPower: 0}));
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60, standbyPower}});
        await minutes(60);

        // Whole watts on the device, the exact value in the energy meter
        expect(charger.getCapabilityValue('measure_power')).toBe(watts);
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(kwhPerHour, 6);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('follows a change of the setting', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 0, compressorPower: 0}));
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(0);
        expect(charger.getCapabilityValue('measure_power')).toBe(6);

        await world.changeSettings(charger, {standbyPower: 12});
        await seconds(10);
        expect(charger.getCapabilityValue('measure_power')).toBe(12);
    });

    it('is not part of the compressor energy of a charge', async () => {
        jest.setSystemTime(BEFORE_THE_CHARGE);
        world.cics.set(ADDRESS, chargeReading);
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60, standbyPower: 50}});
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(85);

        // The flow card reports what the CiC measured
        const [{tokens}] = world.startedFlows('heatcharger_charge_completed');
        expect(tokens.compressor_kwh).toBeCloseTo(0.775, 3);
        // The two numbers of the card added up: 0.775 kWh of the compressor and 0.293 kWh of the element
        // (9 minutes at the default of 1950 W)
        expect(tokens.total_kwh).toBeCloseTo(1.068, 3);
        // The energy meter has the standby power in it: 0.7794 kWh of the compressor and 85 minutes at 50 W
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.7794 + 85 / 60 * 0.05, 4);
    });
});

describe('device screens', () => {
    const definition = (id: string) => manifest.capabilities[id.split('.')[0]];
    const hidden = (id: string) => definition(id)?.uiComponent === null;
    /** The title on the tile: the title of the driver when it has one, otherwise that of the capability */
    const title = (driverId: string, id: string) =>
        driverManifest(driverId).capabilitiesOptions?.[id]?.title ?? definition(id)?.title;

    it('shows the HeatBattery as 8 tiles in 4 rows of two', () => {
        const {capabilities} = driverManifest('quatt_heatbattery');
        // On a phone the tiles are in two columns, in the order of this list: left, right, left, right
        expect(capabilities.filter((id) => !hidden(id))).toEqual([
            'measure_heatbattery_shower_minutes', 'measure_alle_mode',
            'measure_heatbattery_temperature_top', 'measure_power',
            'measure_heatbattery_temperature_middle', 'meter_power',
            'measure_heatbattery_temperature_bottom', 'measure_heatbattery_antilegionella',
        ]);
        // The values that are only for Flow and Insights come after the tiles
        expect(capabilities.slice(8).every(hidden)).toBe(true);
        expect(capabilities.slice(8).sort()).toEqual([
            'alle_mode_number', 'measure_heatbattery_boost', 'measure_heatbattery_charging',
            'measure_heatbattery_discharging', 'measure_heatbattery_element',
        ]);
    });

    it('shows the HeatCharger as 6 tiles in 3 rows of two', () => {
        const {capabilities} = driverManifest('quatt_heatcharger');
        expect(capabilities.filter((id) => !hidden(id))).toEqual([
            'measure_power', 'meter_power',
            'measure_heatcharger_temperature_inlet', 'measure_heatcharger_temperature_supply',
            'measure_heatcharger_element_ch', 'measure_heatcharger_pressure',
        ]);
        expect(capabilities.slice(6).every(hidden)).toBe(true);
        expect(capabilities.slice(6).sort()).toEqual(['measure_heatcharger_power.compressor', 'measure_heatcharger_power.element_ch']);
    });

    it('has short titles on the tiles', () => {
        const titles = (driverId: string) => driverManifest(driverId).capabilities
            .filter((id) => !hidden(id)).map((id) => title(driverId, id)?.nl);
        expect(titles('quatt_heatbattery')).toEqual([
            'Doucheminuten', 'Toestand', 'Boven', 'Vermogen element', 'Midden', 'Totaal element', 'Onder', 'Anti-legionella',
        ]);
        // Homey's own title for the power of the HeatCharger: "Vermogen". The energy meters are named as what they
        // are, a running total since the device was added, and not a value per day.
        expect(titles('quatt_heatcharger')).toEqual([undefined, 'Totaal', 'Cv-water in', 'Aanvoer cv', 'Element cv', 'Druk']);
        expect(title('quatt_heatcharger', 'meter_power')?.en).toBe('Total');
        const english = driverManifest('quatt_heatbattery').capabilities.filter((id) => !hidden(id))
            .map((id) => title('quatt_heatbattery', id)?.en);
        expect(english).toEqual([
            'Shower minutes', 'Mode', 'Top', 'Element power', 'Middle', 'Element total', 'Bottom', 'Anti-legionella',
        ]);
    });

    it('shows the energy with two decimals and the power in whole watts', () => {
        for (const id of ['quatt_heatbattery', 'quatt_heatcharger']) {
            const options = driverManifest(id).capabilitiesOptions;
            expect(options?.measure_power?.decimals).toBe(0);
            expect(options?.meter_power?.decimals).toBe(2);
        }
    });

    it('marks the power of the HeatBattery as an estimate for Homey Energy', () => {
        // The element is calculated from the mode. The power of the HeatCharger is mostly measured by the CiC.
        expect(driverManifest('quatt_heatbattery').capabilitiesOptions?.measure_power?.approximated).toBe(true);
        expect(driverManifest('quatt_heatcharger').capabilitiesOptions?.measure_power?.approximated).toBeUndefined();
    });

    it('keeps the mode number for Insights, without the automatic flow cards of Homey', () => {
        // Homey adds "becomes greater than" and "becomes less than" cards to every number capability
        // whose id starts with measure_ or meter_. For a mode number those cards make no sense.
        const numbers = Object.keys(manifest.capabilities).filter((id) => /mode_number/.test(id));
        expect(numbers).toEqual(['alle_mode_number']);
        expect(manifest.capabilities.alle_mode_number).toMatchObject({type: 'number', insights: true, uiComponent: null});
    });

    it('has an icon of its own for every tile, and the file exists', () => {
        const icons: string[] = [];
        for (const driverId of ['quatt_heatbattery', 'quatt_heatcharger']) {
            for (const id of driverManifest(driverId).capabilities.filter((entry) => !/^(measure|meter)_power$/.test(entry))) {
                const icon = definition(id)?.icon;
                expect(typeof icon).toBe('string');
                expect(fs.existsSync(path.join(__dirname, '../..', String(icon)))).toBe(true);
                if (!hidden(id)) {
                    icons.push(String(icon));
                }
            }
        }
        // Top, middle and bottom, and water in and water out, are told apart by their icon.
        // The element of the HeatBattery is not a tile, so only the tile of the backup heater uses the element icon.
        expect(new Set(icons).size).toBe(icons.length);
        expect(icons).toHaveLength(10);
    });
});

describe('every All-Electric mode', () => {
    // mode, charging, discharging, element for hot water, backup heater for central heating, boost
    const modes: [number, boolean, boolean, boolean, boolean, boolean][] = [
        [0, false, false, false, false, false],
        [1, false, false, false, false, false],
        [2, true, false, false, false, false],
        [3, true, false, true, false, true],
        [4, true, false, true, false, false],
        [5, true, false, true, false, false],
        [6, true, false, false, true, false],
        [7, false, false, false, true, false],
        [8, false, true, false, false, false],
        [9, false, true, false, true, false],
        [10, false, false, false, false, false],
        [11, false, false, false, false, false],
        [12, false, false, false, false, false],
        [13, true, false, false, false, false],
        [14, true, false, false, false, false],
        [15, true, false, false, true, false],
    ];

    it.each(modes)('shows mode %i on both devices', async (mode, charging, discharging, element, heater, boost) => {
        world.cics.set(ADDRESS, () => reading({mode, compressorPower: 500}));
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger', {settings: {standbyPower: 0}});
        await seconds(0);

        expect(battery.getCapabilityValue('measure_alle_mode')).toBe(String(mode));
        expect(battery.getCapabilityValue('alle_mode_number')).toBe(mode);
        expect(battery.getCapabilityValue('measure_heatbattery_charging')).toBe(charging);
        expect(battery.getCapabilityValue('measure_heatbattery_discharging')).toBe(discharging);
        expect(battery.getCapabilityValue('measure_heatbattery_boost')).toBe(boost);
        // The element for hot water is counted at the HeatBattery
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBe(element);
        expect(battery.getCapabilityValue('measure_power')).toBe(element ? 1950 : 0);
        // The compressor and the backup heater for central heating are counted at the HeatCharger
        expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBe(heater);
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(500);
        expect(charger.getCapabilityValue('measure_heatcharger_power.element_ch')).toBe(heater ? 2000 : 0);
        expect(charger.getCapabilityValue('measure_power')).toBe(heater ? 2500 : 500);

        expect(await world.checkCondition('heatbattery_mode_is', {device: battery, mode: String(mode)})).toBe(true);
        expect(await world.checkCondition('heatbattery_mode_is', {device: battery, mode: String((mode + 1) % 16)})).toBe(false);
        expect(await world.checkCondition('heatbattery_is_charging', {device: battery})).toBe(charging);
        expect(await world.checkCondition('heatbattery_element_is_on', {device: battery})).toBe(element);
        // Only a charge starts a flow at the first reading
        expect(world.triggered.map((entry) => entry.card)).toEqual(charging ? ['heatcharger_charge_started'] : []);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('has the same names in the capability, the flow card and the code', () => {
        const expected = ALL_ELECTRIC_MODES.map((mode) => ({id: String(mode.id), title: mode.title}));
        expect(manifest.capabilities.measure_alle_mode.values).toEqual(expected);
        const card = manifest.flow.conditions.find((entry) => entry.id === 'heatbattery_mode_is');
        expect(card?.args?.find((argument) => argument.name === 'mode')?.values).toEqual(expected);
    });

    it('counts a charge in every charging mode, and each element at its own device', async () => {
        // One minute per mode, in an order that keeps the charge going: every pause is shorter than 3 minutes
        const sequence = [0, 2, 3, 4, 5, 6, 13, 14, 15, 7, 2, 8, 9, 2, 10, 11, 12, 1, 0, 0, 0, 0];
        let index = 0;
        world.cics.set(ADDRESS, () => reading({mode: sequence[Math.min(index, sequence.length - 1)], compressorPower: 600}));
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60}});
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60, standbyPower: 0}});
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        for (index = 1; index < sequence.length; index++) {
            await minutes(1);
        }

        const [{tokens}] = world.startedFlows('heatcharger_charge_completed');
        // From the first reading with mode 2 to the last one (minute 1 to minute 13)
        expect(tokens.duration).toBe(12);
        // Charging modes in order; modes 7, 8 and 9 are not charging, so they are not listed
        expect(tokens.modes).toBe('2, 3, 4, 5, 6, 13, 14, 15, 2');
        // The element for hot water in modes 3, 4 and 5, for one minute each
        expect(tokens.element_minutes).toBe(3);
        // 3 minutes at 1950 W is 0.0975 kWh; the card has three decimals
        expect(tokens.element_kwh).toBeCloseTo(0.098, 3);
        // The same three minutes at 1950 W on the meter of the HeatBattery
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.0975, 4);
        // The HeatCharger: 21 minutes of compressor at 600 W, and the backup heater for central heating
        // in modes 6, 15, 7 and 9, for one minute each at 2000 W
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(21 / 60 * 0.6 + 4 / 60 * 2, 4);
        expect(errorsOf(battery, charger)).toEqual([]);
    });
});

describe('incomplete data from the CiC', () => {
    it('shows no HeatBattery values when the CiC leaves them out, and stays available', async () => {
        world.cics.set(ADDRESS, () => ({...reading({mode: 2}), hb: null}));
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(30);

        expect(battery.getAvailable()).toBe(true);
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_temperature_top')).toBeNull();
        expect(battery.getCapabilityValue('measure_alle_mode')).toBe('2');
        expect(battery.getCapabilityValue('measure_heatbattery_charging')).toBe(true);
        expect(battery.getCapabilityValue('measure_power')).toBe(0);
        expect(charger.getCapabilityValue('measure_power')).toBe(624);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('counts only the standby power when the CiC leaves out the HeatCharger', async () => {
        world.cics.set(ADDRESS, () => ({...reading({mode: 4}), hc: null}));
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(30);

        expect(charger.getAvailable()).toBe(true);
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(0);
        expect(charger.getCapabilityValue('measure_power')).toBe(6);
        expect(charger.getCapabilityValue('measure_heatcharger_temperature_inlet')).toBeNull();
        expect(charger.getCapabilityValue('measure_heatcharger_temperature_supply')).toBeNull();
        expect(charger.getCapabilityValue('measure_heatcharger_pressure')).toBeNull();
        // The element follows the mode, so the HeatBattery still counts it
        expect(battery.getCapabilityValue('measure_power')).toBe(1950);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('shows no mode when the CiC leaves out the All-Electric control', async () => {
        world.cics.set(ADDRESS, () => ({...reading(), qcAllE: null}));
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(30);

        expect(battery.getAvailable()).toBe(true);
        expect(battery.getCapabilityValue('measure_alle_mode')).toBeNull();
        expect(battery.getCapabilityValue('alle_mode_number')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_charging')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_element')).toBeNull();
        expect(battery.getCapabilityValue('measure_power')).toBe(0);
        expect(battery.getCapabilityValue('measure_heatbattery_antilegionella')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(44);
        expect(charger.getCapabilityValue('measure_power')).toBe(624);
        expect(charger.getCapabilityValue('measure_heatcharger_element_ch')).toBeNull();
        expect(world.triggered).toEqual([]);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('ignores values of the wrong type', async () => {
        world.cics.set(ADDRESS, () => {
            const stats = reading({mode: 2});
            Object.assign(stats.hb as object, {topTemperature: '53.7', bottomTemperature: NaN, showerMinutes: null});
            Object.assign(stats.hc as object, {electricalPower: 'abc', heatingSystemPressure: undefined});
            Object.assign(stats.qcAllE as object, {isAntilegionellaActive: 'yes'});
            return stats;
        });
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(30);

        expect(battery.getCapabilityValue('measure_heatbattery_temperature_top')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_temperature_middle')).toBe(53.94);
        expect(battery.getCapabilityValue('measure_heatbattery_temperature_bottom')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBeNull();
        expect(battery.getCapabilityValue('measure_heatbattery_antilegionella')).toBeNull();
        // No compressor power, so only the standby power
        expect(charger.getCapabilityValue('measure_heatcharger_power.compressor')).toBe(0);
        expect(charger.getCapabilityValue('measure_power')).toBe(6);
        expect(charger.getCapabilityValue('measure_heatcharger_pressure')).toBeNull();
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('does not understand a mode that is sent as text', async () => {
        world.cics.set(ADDRESS, () => {
            const stats = reading();
            Object.assign(stats.qcAllE as object, {allESupervisoryControlMode: '4'});
            return stats;
        });
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(30);

        expect(battery.getCapabilityValue('alle_mode_number')).toBeNull();
        expect(battery.getCapabilityValue('measure_power')).toBe(0);
        expect(charger.getCapabilityValue('measure_heatcharger_power.element_ch')).toBe(0);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('keeps the last values while a reading has gaps, and starts no flows for the gap', async () => {
        let current = reading({mode: 2, showerMinutes: 30, pressure: 1.5});
        world.cics.set(ADDRESS, () => current);
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(10);
        world.triggered.length = 0;

        current = {...reading(), hb: null, hc: null, qcAllE: {allESupervisoryControlMode: null, isAntilegionellaActive: null}};
        await seconds(10);
        current = reading({mode: 2, showerMinutes: 30, pressure: 1.5});
        await seconds(10);

        // The same mode, shower minutes and pressure as before the gap: nothing changed
        expect(world.triggered).toEqual([]);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('works the same on a system with one outdoor unit', async () => {
        world.cics.set(ADDRESS, () => ({...reading({mode: 2}), hp2: null}) as unknown as CicStats);
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        await seconds(10);

        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(44);
        expect(battery.getCapabilityValue('measure_alle_mode')).toBe('2');
        expect(charger.getCapabilityValue('measure_power')).toBe(624);
        expect(errorsOf(battery, charger)).toEqual([]);
    });
});

describe('language', () => {
    it.each([
        ['nl', 'Rust', 'Laden - normaal'],
        ['en', 'Idle', 'Charge - normal'],
        ['de', 'Idle', 'Charge - normal'],
    ])('names the modes in the language of Homey (%s)', async (language, idle, charging) => {
        world.language = language;
        let current = reading({mode: 0});
        world.cics.set(ADDRESS, () => current);
        const battery = await world.addDevice('quatt_heatbattery');
        const charger = await world.addDevice('quatt_heatcharger');
        world.flows.push(
            {card: 'heatbattery_mode_changed', args: {device: battery}},
            {card: 'heatcharger_charge_started', args: {device: charger}},
        );
        await seconds(10);
        current = reading({mode: 2});
        await seconds(10);

        expect(world.startedFlows('heatbattery_mode_changed').map((flow) => flow.tokens))
            .toEqual([{mode: charging, mode_id: 2, previous_mode: idle}]);
        expect(world.startedFlows('heatcharger_charge_started').map((flow) => flow.tokens.mode)).toEqual([charging]);
    });

    it('has an English and a Dutch text for everything of the All-Electric devices', () => {
        const missing: string[] = [];
        const check = (value: unknown, where: string): void => {
            if (Array.isArray(value)) {
                value.forEach((entry, index) => check(entry, `${where}[${index}]`));
            } else if (typeof value === 'object' && value !== null) {
                const record = value as Record<string, unknown>;
                if ('en' in record || 'nl' in record) {
                    for (const language of ['en', 'nl']) {
                        if (typeof record[language] !== 'string' || (record[language] as string).trim() === '') {
                            missing.push(`${where}.${language}`);
                        }
                    }
                }
                Object.entries(record).forEach(([key, entry]) => check(entry, `${where}.${key}`));
            }
        };
        const isAllElectric = (id: string) => /^(alle_|measure_alle_|measure_heatbattery_|measure_heatcharger_|heatbattery_|heatcharger_)/.test(id);

        for (const id of ['quatt_heatbattery', 'quatt_heatcharger']) {
            check(driverManifest(id), id);
        }
        Object.entries(manifest.capabilities).filter(([id]) => isAllElectric(id)).forEach(([id, entry]) => check(entry, id));
        for (const type of ['triggers', 'conditions'] as const) {
            manifest.flow[type].filter((card) => isAllElectric(card.id)).forEach((card) => check(card, card.id));
        }
        check(manifest.widgets?.['quatt-heatbattery'], 'widget');
        expect(missing).toEqual([]);
    });
});

describe('settings', () => {
    it.each([
        [2, 2], [30, 30], [60, 60], [1, 2], [100, 60], [0, 10], ['abc', 10], [null, 10], [undefined, 10],
    ])('reads the CiC every %p as every %i seconds', async (updateInterval, interval) => {
        await world.addDevice('quatt_heatbattery', {settings: {updateInterval}});
        await seconds(0);
        world.requests.length = 0;
        await seconds(120);

        expect(world.requests).toHaveLength(120 / interval);
    });

    it('goes back to the address of the pairing when the entered IP address is removed', async () => {
        world.cics.set(NEW_ADDRESS, () => reading({showerMinutes: 12}));
        const battery = await world.addDevice('quatt_heatbattery', {settings: {ipAddress: ` ${NEW_ADDRESS} `}});
        await seconds(0);
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(12);

        await world.changeSettings(battery, {ipAddress: ''});
        await seconds(10);
        expect(battery.getCapabilityValue('measure_heatbattery_shower_minutes')).toBe(44);
        expect(errorsOf(battery)).toEqual([]);
    });

    it.each([
        [1, 1], [3, 3], [10, 10], [30, 30], [0, 1], [null, 3], ['abc', 3],
    ])('ends a charge with setting %p %i minutes after the last charging reading', async (chargeEndMinutes, wait) => {
        let current = reading({mode: 2});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60, chargeEndMinutes}});
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        // Charging readings from minute 0 up to and including minute 5
        await minutes(5);
        current = reading({mode: 0});
        await minutes(wait - 1);
        expect(world.startedFlows('heatcharger_charge_completed')).toEqual([]);
        await minutes(1);

        expect(world.startedFlows('heatcharger_charge_completed').map((flow) => flow.tokens.duration)).toEqual([5]);
    });

    it('follows a changed end time while a charge is running', async () => {
        let current = reading({mode: 2});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        world.flows.push({card: 'heatcharger_charge_completed', args: {device: charger}});
        await minutes(5);
        await world.changeSettings(charger, {chargeEndMinutes: 10});
        current = reading({mode: 0});
        await minutes(9);
        expect(world.startedFlows('heatcharger_charge_completed')).toEqual([]);
        await minutes(1);

        expect(world.startedFlows('heatcharger_charge_completed')).toHaveLength(1);
    });
});

describe('restart of the app', () => {
    it('keeps the energy meters and counts on', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 4, compressorPower: 600}));
        let battery = await world.addDevice('quatt_heatbattery');
        let charger = await world.addDevice('quatt_heatcharger', {settings: {standbyPower: 0}});
        await minutes(10);
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.1, 3);
        // 10 minutes of element at 1950 W
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.325, 3);

        battery = await world.restartDevice(battery);
        charger = await world.restartDevice(charger);
        await minutes(10);

        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.2, 3);
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(0.65, 3);
        expect(errorsOf(battery, charger)).toEqual([]);
    });

    it('counts a running charge from the restart', async () => {
        jest.setSystemTime(BEFORE_THE_CHARGE);
        world.cics.set(ADDRESS, chargeReading);
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60, elementPower: 1900}});
        let charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        world.flows.push(
            {card: 'heatcharger_charge_started', args: {device: charger}},
            {card: 'heatcharger_charge_completed', args: {device: charger}},
        );
        // The charge runs from 7:52 to 9:09 UTC, the app restarts at 8:19, before the element comes on
        await minutes(30);
        charger = await world.restartDevice(charger);
        await minutes(55);

        expect(world.startedFlows('heatcharger_charge_started')).toHaveLength(2);
        const completed = world.startedFlows('heatcharger_charge_completed');
        expect(completed).toHaveLength(1);
        // 8:19 to 9:09
        expect(completed[0].tokens.duration).toBe(50);
        expect(completed[0].tokens.shower_minutes_start).toBe(41);
        expect(completed[0].tokens.element_minutes).toBe(9);
        expect(completed[0].tokens.element_kwh).toBeCloseTo(0.285, 3);
        expect(completed[0].tokens.modes).toBe('2, 4, 2');
        // The energy meter does not lose the part before the restart
        expect(charger.getCapabilityValue('meter_power')).toBeCloseTo(0.7879, 4);
        expect(errorsOf(battery, charger)).toEqual([]);
    });
});

describe('flow triggers', () => {
    it('starts no flows for the first reading, except for a charge that is running', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 4, showerMinutes: 5, pressure: 0.5, antilegionella: true}));
        await world.addDevice('quatt_heatbattery');
        await world.addDevice('quatt_heatcharger');
        await seconds(30);

        expect(world.triggered.map((entry) => entry.card)).toEqual(['heatcharger_charge_started']);
    });

    it('starts the shower minutes flow only when the value drops through the chosen number', async () => {
        let current = reading({showerMinutes: 30});
        world.cics.set(ADDRESS, () => current);
        const battery = await world.addDevice('quatt_heatbattery');
        world.flows.push({card: 'heatbattery_shower_minutes_below', args: {device: battery, minutes: 20}});
        await seconds(0);
        for (const showerMinutes of [25, 20, 19, 15, 22, 21, 20, 19.5, 19, 30, 10]) {
            current = reading({showerMinutes});
            await seconds(10);
        }

        // 20 to 19, 20 to 19.5 and 30 to 10
        expect(world.startedFlows('heatbattery_shower_minutes_below').map((flow) => flow.tokens.shower_minutes))
            .toEqual([19, 19.5, 10]);
    });

    it('starts the pressure flow when the pressure has stayed below the chosen value for a minute', async () => {
        let current = reading({pressure: 1.5});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger');
        world.flows.push({card: 'heatcharger_pressure_below', args: {device: charger, pressure: 1}});
        await seconds(0);
        const started = () => world.startedFlows('heatcharger_pressure_below').map((flow) => flow.tokens.pressure);
        /** One reading every 10 seconds */
        const read = async (...pressures: number[]) => {
            for (const pressure of pressures) {
                current = reading({pressure});
                await seconds(10);
            }
        };

        // A dip of less than a minute does not start the flow
        await read(0.9, 0.9, 0.9, 1.2);
        expect(started()).toEqual([]);

        // Below 1 bar from now on: after 50 seconds nothing yet, after a minute the flow starts
        await read(0.95, 0.9, 0.9, 0.9, 0.9, 0.9);
        expect(started()).toEqual([]);
        await read(0.85);
        expect(started()).toEqual([0.85]);

        // It starts once, however long the pressure stays low or keeps dropping
        await read(0.8, 0.8, 0.7);
        await minutes(10);
        expect(started()).toEqual([0.85]);

        // Back to the chosen value or above it, and below it again: a new start after a minute
        await read(1, 0.8);
        await seconds(50);
        expect(started()).toEqual([0.85]);
        await seconds(10);
        expect(started()).toEqual([0.85, 0.8]);

        expect(await world.checkCondition('heatcharger_pressure_compare', {device: charger, pressure: 0.7})).toBe(true);
        expect(await world.checkCondition('heatcharger_pressure_compare', {device: charger, pressure: 0.8})).toBe(false);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('lets every flow start at the pressure that it has chosen', async () => {
        let current = reading({pressure: 2});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger', {settings: {updateInterval: 60}});
        for (const pressure of [1.5, 1.2, 1]) {
            world.flows.push({card: 'heatcharger_pressure_below', args: {device: charger, pressure}});
        }
        // A slow leak: 0.1 bar less every 5 minutes
        for (const pressure of [1.9, 1.8, 1.7, 1.6, 1.5, 1.4, 1.3, 1.2, 1.1]) {
            current = reading({pressure});
            await minutes(5);
        }

        const starts = (pressure: number) => world.startedFlows('heatcharger_pressure_below', {pressure}).map((flow) => flow.tokens.pressure);
        expect(starts(1.5)).toEqual([1.4]);
        expect(starts(1.2)).toEqual([1.1]);
        expect(starts(1)).toEqual([]);
    });

    it('does not start the pressure flow after a restart with a pressure that was already low', async () => {
        world.cics.set(ADDRESS, () => reading({pressure: 0.8}));
        let charger = await world.addDevice('quatt_heatcharger');
        world.flows.push({card: 'heatcharger_pressure_below', args: {device: charger, pressure: 1}});
        await minutes(5);
        charger = await world.restartDevice(charger);
        await minutes(5);

        expect(world.startedFlows('heatcharger_pressure_below')).toEqual([]);
        // The app did not ask Homey either: the pressure never dropped
        expect(world.triggered.map((entry) => entry.card)).not.toContain('heatcharger_pressure_below');
    });

    it('asks Homey about the pressure flow only for a few minutes after a drop', async () => {
        let current = reading({pressure: 1.5});
        world.cics.set(ADDRESS, () => current);
        await world.addDevice('quatt_heatcharger');
        const asked = () => world.triggered.filter((entry) => entry.card === 'heatcharger_pressure_below').length;
        await minutes(10);
        expect(asked()).toBe(0);

        current = reading({pressure: 1.4});
        await minutes(4);
        // From the drop until 3 minutes later, one reading every 10 seconds
        expect(asked()).toBe(19);
        await minutes(30);
        expect(asked()).toBe(19);

        // A rising pressure cannot start the flow
        current = reading({pressure: 1.6});
        await minutes(5);
        expect(asked()).toBe(19);
    });

    it('reports every minute that the element is on once, up to the 240 minutes of the flow card', async () => {
        // Mode 4: the element for hot water charges the HeatBattery
        world.cics.set(ADDRESS, () => reading({mode: 4, compressorPower: 0}));
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60}});
        world.flows.push(
            {card: 'heatbattery_element_on_for', args: {device: battery, minutes: 1}},
            {card: 'heatbattery_element_on_for', args: {device: battery, minutes: 240}},
        );
        await minutes(300);

        const reported = world.triggered.filter((entry) => entry.card === 'heatbattery_element_on_for').map((entry) => entry.state.minutes);
        expect(reported).toEqual(Array.from({length: 240}, (_, index) => index + 1));
        expect(world.startedFlows('heatbattery_element_on_for', {minutes: 1})).toHaveLength(1);
        expect(world.startedFlows('heatbattery_element_on_for', {minutes: 240})).toHaveLength(1);
        // 5 hours at 1950 W
        expect(battery.getCapabilityValue('meter_power')).toBeCloseTo(9.75, 3);
        expect(errorsOf(battery)).toEqual([]);
    });

    it('reports the minutes of the element at once after a gap in the readings', async () => {
        jest.spyOn(QuattLocator.prototype, 'findQuattByHostname').mockResolvedValue(null);
        world.cics.set(ADDRESS, () => reading({mode: 4}));
        const battery = await world.addDevice('quatt_heatbattery', {settings: {updateInterval: 60}});
        world.flows.push({card: 'heatbattery_element_on_for', args: {device: battery, minutes: 10}});
        await minutes(2);
        world.cics.delete(ADDRESS);
        await minutes(20);
        world.cics.set(ADDRESS, () => reading({mode: 4}));
        await minutes(1);

        expect(world.startedFlows('heatbattery_element_on_for')).toHaveLength(1);
        expect(errorsOf(battery)).toEqual([]);
    });

    it('starts the element flows when the element for hot water goes on and off, not for the backup heater', async () => {
        let current = reading({mode: 2});
        world.cics.set(ADDRESS, () => current);
        const battery = await world.addDevice('quatt_heatbattery');
        for (const state of ['on', 'off']) {
            world.flows.push({card: 'heatbattery_element_changed', args: {device: battery, state}});
        }
        await seconds(0);
        /** The number of starts of the "on" flow and of the "off" flow after the next reading with this mode */
        const startsAfter = async (mode: number) => {
            current = reading({mode});
            await seconds(10);
            return ['on', 'off'].map((state) => world.startedFlows('heatbattery_element_changed', {state}).length);
        };

        // Charging with the element for hot water
        expect(await startsAfter(4)).toEqual([1, 0]);
        // Charging with the backup heater for central heating: the element of the HeatBattery goes off
        expect(await startsAfter(6)).toEqual([1, 1]);
        expect(await startsAfter(7)).toEqual([1, 1]);
        // A boost uses the element for hot water again
        expect(await startsAfter(3)).toEqual([2, 1]);
        expect(await startsAfter(3)).toEqual([2, 1]);
        expect(await startsAfter(0)).toEqual([2, 2]);
        expect(errorsOf(battery)).toEqual([]);
    });

    it('does not start the pressure flow for a pressure that keeps going up and down around the chosen value', async () => {
        // Like a real installation during a charge: the pressure that the CiC reports moves between 1.6 and 2.1 bar
        const pattern = [1.7, 1.9, 1.8, 1.7, 1.7, 1.9, 1.6, 1.7, 1.8, 2.1, 1.7, 1.7, 1.7, 1.7, 1.9, 1.7];
        let current = reading({pressure: 1.9});
        world.cics.set(ADDRESS, () => current);
        const charger = await world.addDevice('quatt_heatcharger');
        world.flows.push({card: 'heatcharger_pressure_below', args: {device: charger, pressure: 1.8}});
        await seconds(0);
        // 10 minutes, one reading every 10 seconds: never below 1.8 bar for a whole minute
        for (let index = 0; index < 60; index++) {
            current = reading({pressure: pattern[index % pattern.length]});
            await seconds(10);
        }
        expect(world.startedFlows('heatcharger_pressure_below')).toEqual([]);

        // A real drop: one start, a minute after the pressure went below 1.8 bar
        current = reading({pressure: 1.9});
        await seconds(10);
        current = reading({pressure: 1.6});
        await minutes(5);
        expect(world.startedFlows('heatcharger_pressure_below').map((flow) => flow.tokens.pressure)).toEqual([1.6]);
        expect(errorsOf(charger)).toEqual([]);
    });

    it('uses every flow card of the manifest in the code, and no others', () => {
        const source = ['quatt_heatbattery', 'quatt_heatcharger']
            .flatMap((id) => ['driver.ts', 'device.ts'].map((file) => path.join(__dirname, '../../drivers', id, file)))
            .map((file) => fs.readFileSync(file, 'utf8'))
            .join('\n');
        const used = (pattern: RegExp) => [...new Set([...source.matchAll(pattern)].map((match) => match[1]))].sort();
        const declared = (type: 'triggers' | 'conditions') => manifest.flow[type]
            .map((card) => card.id).filter((id) => /^(heatbattery_|heatcharger_)/.test(id)).sort();

        expect(used(/getDeviceTriggerCard\('([^']+)'\)/g)).toEqual(declared('triggers'));
        expect(used(/getConditionCard\('([^']+)'\)/g)).toEqual(declared('conditions'));
        // Every card belongs to the driver that it is written for
        for (const type of ['triggers', 'conditions'] as const) {
            for (const card of manifest.flow[type].filter((entry) => /^(heatbattery_|heatcharger_)/.test(entry.id))) {
                const driverId = card.id.startsWith('heatbattery_') ? 'quatt_heatbattery' : 'quatt_heatcharger';
                expect(card.args?.find((argument) => argument.type === 'device')?.filter).toBe(`driver_id=${driverId}`);
            }
        }
    });

    it('sets every capability of the manifest in the code, and no others', () => {
        // The energy meter is counted in the code that both devices share
        const shared = fs.readFileSync(path.join(__dirname, 'all-electric-device.ts'), 'utf8');
        for (const id of ['quatt_heatbattery', 'quatt_heatcharger']) {
            const source = fs.readFileSync(path.join(__dirname, '../../drivers', id, 'device.ts'), 'utf8') + shared;
            const set = [...new Set([...source.matchAll(/set(?:Capability)?Value\('([^']+)'/g)].map((match) => match[1]))].sort();
            expect(set).toEqual([...driverManifest(id).capabilities].sort());
        }
    });
});

describe('widget', () => {
    interface WidgetApi {
        getStatus(request: { homey: unknown; params: { deviceId?: string } }): Promise<Record<string, unknown>>;
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const api = require('../../widgets/quatt-heatbattery/api') as WidgetApi;

    it('gives the values of the HeatBattery and of its HeatCharger', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 4, compressorPower: 31}));
        await world.addDevice('quatt_heatbattery');
        await world.addDevice('quatt_heatcharger');
        await seconds(0);

        expect(await api.getStatus({homey: world.homey, params: {}})).toEqual({
            showerMinutes: 44,
            topTemperature: 53.7,
            middleTemperature: 53.94,
            bottomTemperature: 43.81,
            modeId: 4,
            modeTitle: {en: 'Charge - backup', nl: 'Laden - element'},
            charging: true,
            discharging: false,
            boost: false,
            antilegionella: false,
            // The element for hot water, from the HeatBattery
            element: true,
            elementPower: 1950,
            hasCharger: true,
            // The compressor and the standby power, from the HeatCharger
            chargerPower: 37,
            pressure: 2.1,
        });
    });

    it('works without the HeatCharger and before the first reading', async () => {
        world.cics.delete(ADDRESS);
        await world.addDevice('quatt_heatbattery');
        await seconds(0);

        expect(await api.getStatus({homey: world.homey, params: {}})).toEqual({
            showerMinutes: null,
            topTemperature: null,
            middleTemperature: null,
            bottomTemperature: null,
            modeId: null,
            modeTitle: null,
            charging: false,
            discharging: false,
            boost: false,
            antilegionella: false,
            element: false,
            elementPower: null,
            hasCharger: false,
            chargerPower: null,
            pressure: null,
        });
    });

    it('gives the element without the HeatCharger', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 3}));
        await world.addDevice('quatt_heatbattery', {settings: {elementPower: 1900}});
        await seconds(0);

        expect(await api.getStatus({homey: world.homey, params: {}})).toMatchObject({
            boost: true, element: true, elementPower: 1900, hasCharger: false, chargerPower: null, pressure: null,
        });
    });

    it('shows a mode that the app does not know as a number', async () => {
        world.cics.set(ADDRESS, () => reading({mode: 16}));
        await world.addDevice('quatt_heatbattery');
        await seconds(0);

        expect(await api.getStatus({homey: world.homey, params: {}})).toMatchObject({modeId: 16, modeTitle: null});
    });

    it('gives the system of the chosen HeatBattery when there are two', async () => {
        world.cics.set(NEW_ADDRESS, () => reading({mode: 0, showerMinutes: 12, compressorPower: 0}));
        await world.addDevice('quatt_heatbattery');
        await world.addDevice('quatt_heatcharger');
        const other = await world.addDevice('quatt_heatbattery', {hostname: OTHER_HOSTNAME, address: NEW_ADDRESS});
        await world.addDevice('quatt_heatcharger', {hostname: OTHER_HOSTNAME, address: NEW_ADDRESS});
        await seconds(0);

        expect(await api.getStatus({homey: world.homey, params: {deviceId: encodeURIComponent(other.getId())}}))
            .toMatchObject({showerMinutes: 12, modeId: 0, hasCharger: true, chargerPower: 6, elementPower: 0});
        // Without a choice, or with an unknown id, the first HeatBattery
        expect(await api.getStatus({homey: world.homey, params: {}})).toMatchObject({showerMinutes: 44, chargerPower: 624});
        expect(await api.getStatus({homey: world.homey, params: {deviceId: 'unknown'}})).toMatchObject({showerMinutes: 44});
    });

    it('fails when there is no HeatBattery', async () => {
        await expect(api.getStatus({homey: world.homey, params: {}})).rejects.toThrow('No Quatt HeatBattery found');
        await world.addDevice('quatt_heatcharger');
        await expect(api.getStatus({homey: world.homey, params: {}})).rejects.toThrow('No Quatt HeatBattery found');
    });
});
