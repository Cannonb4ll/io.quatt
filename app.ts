import Homey from 'homey';
import {QuattCredentialManager, QuattCredentials, QuattCredentialsBackend, QuattRemoteApiClient, QuattTokens} from './lib/quatt';

/**
 * Keeps the remote API credentials of a CiC in the store of that CiC device, the single
 * source for the CiC and every Chill of its installation. Device stores can't be read
 * through the Web API, unlike app settings, and deleting the CiC device takes the
 * credentials with it.
 */
class CicDeviceCredentialsBackend implements QuattCredentialsBackend {
    constructor(private readonly homey: Homey.App['homey']) {
    }

    private async findCicDevice(cicId: string): Promise<Homey.Device | null> {
        let driver: Homey.Driver;
        try {
            driver = this.homey.drivers.getDriver('quatt_heatpump');
        } catch (error) {
            // The heatpump driver isn't initialised yet while the app starts.
            return null;
        }
        await driver.ready();
        const device = driver.getDevices().find((candidate) => candidate.getStoreValue('remoteCicId') === cicId);
        return device ?? null;
    }

    async load(cicId: string): Promise<QuattCredentials | null> {
        const device = await this.findCicDevice(cicId);
        if (!device) {
            return null;
        }

        const tokens = device.getStoreValue('remoteTokens') as QuattTokens | undefined;
        const installationId = device.getStoreValue('remoteInstallationId') as string | undefined;
        return tokens && installationId ? {cicId, installationId, tokens} : null;
    }

    async save(credentials: QuattCredentials): Promise<void> {
        const device = await this.findCicDevice(credentials.cicId);
        if (!device) {
            throw new Error(`No Quatt CiC device found for CiC ${credentials.cicId}`);
        }

        // Installation id first: a request that reads in between then never pairs new tokens
        // with the installation of the identity they replace.
        await device.setStoreValue('remoteInstallationId', credentials.installationId);
        await device.setStoreValue('remoteTokens', credentials.tokens);
    }

    async saveTokens(cicId: string, tokens: QuattTokens): Promise<void> {
        const device = await this.findCicDevice(cicId);
        if (!device) {
            throw new Error(`No Quatt CiC device found for CiC ${cicId}`);
        }

        await device.setStoreValue('remoteTokens', tokens);
    }
}



// Define an interface for global app settings
// Note: ipAddress was removed as each device manages its own IP in device.store
export interface AppSettings {
    // Reserved for future global settings
}

class Quatt extends Homey.App {
    private settingsKey = `${this.homey.manifest.id}.settings`;

    private settingsExist: boolean = false;
    private appSettings: AppSettings = {};

    /** Remote API credentials, shared by the CiC and every Chill device. */
    credentials!: QuattCredentialManager;

    async onInit() {
        this.log(`${this.homey.manifest.id} started`);

        const tokenClient = new QuattRemoteApiClient(this.homey.manifest.version);
        this.credentials = new QuattCredentialManager(
            new CicDeviceCredentialsBackend(this.homey),
            (tokens) => tokenClient.requestFreshTokens(tokens),
            this.log.bind(this)
        );

        // A development build of the shared credentials kept them in app settings, which the
        // Web API can read. The CiC device store is the source again, so drop that copy.
        if (this.homey.settings.getKeys().includes('remoteCredentials')) {
            this.homey.settings.unset('remoteCredentials');
        }

        await this.initGlobalVars();
        await this.initSettings();
    }

    async initGlobalVars() {
        this.log('initGlobalVars');

        this.homey.settings.getKeys().forEach((key) => {
            if (key == this.settingsKey) {
                this.settingsExist = true;
            }
        });
    }

    async initSettings() {
        try {
            if (this.settingsExist) {
                this.log('initSettings - Found settings key', this.settingsKey);
                this.appSettings = this.homey.settings.get(this.settingsKey);

                return true;
            }

            this.log(`initSettings - Initializing ${this.settingsKey} with default empty settings object.`);
            // No default global settings needed for this app currently.
            // If global settings were introduced, they would be initialized here.
            this.updateSettings({});

            return true;
        } catch (err) {
            this.error(err);
        }
    }

    getSettings(): AppSettings {
        // Ensure that what's returned from Homey settings is cast to AppSettings
        const settings = this.homey.settings.get(this.settingsKey);
        return (settings || {}) as AppSettings;
    }

    updateSettings(settings: AppSettings) {
        this.debug('updateSettings - New app settings:', { ...settings });

        this.appSettings = settings;
        this.saveSettings();
    }

    private saveSettings() {
        // No need to check for undefined, as appSettings is initialized to {}
        this.homey.settings.set(this.settingsKey, this.appSettings);
        this.log('Saved settings.');
    }

    // TODO add init devices on startup (i.e. reconnect and ensure that the connection is still valid) - This is a good note.

    // Helper to format error/objects for logging - these are fine.
    private static formatLogArg(arg: unknown): string {
        if (arg instanceof Error) return arg.message;
        if (typeof arg === 'string') return arg;
        try {
            return JSON.stringify(arg);
        } catch (e) {
            return String(arg); // Fallback for unstringifiable objects
        }
    }

    private static formatLogArgs(args: unknown[]): string[] {
        return args.map(Quatt.formatLogArg);
    }

    // Consider prefixing these with `this.homey.app.manifest.id` for easier filtering in logs if many apps are installed
    trace(...args: unknown[]): void {
        console.trace(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }

    debug(...args: unknown[]): void {
        console.debug(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }

    info(...args: unknown[]): void {
        console.info(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }

    log(...args: unknown[]): void {
        console.log(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }

    warn(...args: unknown[]): void {
        console.warn(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }

    error(...args: unknown[]): void {
        console.error(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }

    fatal(...args: unknown[]): void {
        console.error(`[${this.homey.manifest.id}]`, ...Quatt.formatLogArgs(args));
    }
}

module.exports = Quatt;
