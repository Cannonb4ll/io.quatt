import Homey from 'homey';
import {QuattChill, QuattCredentialsProvider, QuattRemoteApiClient} from '../../lib/quatt';

interface ChillsCacheEntry {
    fetchedAt: number;
    chills: QuattChill[];
    inflight: Promise<QuattChill[]> | null;
}

class QuattChillDriver extends Homey.Driver {
    // One remote API client per CiC, owned by the driver and shared by all Chill
    // devices of that installation.
    private remoteApiClients: Map<string, QuattRemoteApiClient> = new Map();

    // Cached chills responses per CiC, so interval polls of multiple Chill devices
    // trigger one API call per interval instead of one each.
    private chillsCache: Map<string, ChillsCacheEntry> = new Map();

    async onInit() {
        this.log('Quatt Chill driver has been initialized');
    }

    // The client reads its credentials from the CiC through the app's credential manager on
    // every request, so a client built before a Repair keeps working afterwards.
    getRemoteApiClient(cicId: string): QuattRemoteApiClient {
        let client = this.remoteApiClients.get(cicId);
        if (!client) {
            const app = this.homey.app as unknown as QuattCredentialsProvider;
            client = new QuattRemoteApiClient(this.homey.app.manifest.version, app.credentials.sourceFor(cicId));
            this.remoteApiClients.set(cicId, client);
        }
        return client;
    }

    async getChills(cicId: string, options: {allowCached?: boolean} = {}): Promise<QuattChill[]> {
        const client = this.getRemoteApiClient(cicId);

        const entry = this.chillsCache.get(cicId) ?? {fetchedAt: 0, chills: [], inflight: null};
        this.chillsCache.set(cicId, entry);

        if (options.allowCached) {
            if (entry.inflight) return entry.inflight;
            if (Date.now() - entry.fetchedAt < this.getCacheTtl()) return entry.chills;
        }

        entry.inflight = client.getChills()
            .then((chills) => {
                entry.fetchedAt = Date.now();
                entry.chills = chills;
                return chills;
            })
            .finally(() => {
                entry.inflight = null;
            });

        return entry.inflight;
    }

    // Cache slightly shorter than the fastest configured poll interval, so every
    // device still sees data that is fresh within its own update expectations.
    private getCacheTtl(): number {
        const intervals = this.getDevices().map((device) => {
            const value = (device.getSettings() as {updateInterval?: unknown})?.updateInterval;
            return typeof value === 'number' && value >= 5 ? value : 30;
        });
        const minInterval = intervals.length ? Math.min(...intervals) : 30;
        return minInterval * 0.8 * 1000;
    }

    async onPair(session: Homey.Driver.PairSession) {
        session.setHandler('list_devices', async () => {
            return this.fetchQuattChillDevices();
        });
    }

    private async fetchQuattChillDevices() {
        const heatpumpDriver = this.homey.drivers.getDriver('quatt_heatpump') as Homey.Driver | undefined;
        const heatpumpDevices = heatpumpDriver ? heatpumpDriver.getDevices() : [];
        const results: any[] = [];

        if (heatpumpDevices.length === 0) {
            throw new Error(this.homey.__('pair.chill.noHeatpump'));
        }

        let devicesWithRemoteControl = 0;
        let installationHasChills = false;
        let apiErrorOccurred = false;

        for (const heatpumpDevice of heatpumpDevices) {
            const device = heatpumpDevice as Homey.Device;
            const remoteCicId = device.getStoreValue('remoteCicId') as string | undefined;

            if (!remoteCicId) {
                continue;
            }

            const app = this.homey.app as unknown as QuattCredentialsProvider;
            const credentials = await app.credentials.getCredentials(remoteCicId);
            if (!credentials) {
                continue;
            }
            // Only counted once the credentials are there, so a CiC that still needs a Repair
            // ends in the noRemoteControl message, which tells the user to run it.
            devicesWithRemoteControl++;

            try {
                const remoteClient = this.getRemoteApiClient(credentials.cicId);

                if (await remoteClient.hasChills().catch(() => false)) {
                    installationHasChills = true;
                }

                const chills = await remoteClient.getChills();

                for (const chill of chills) {
                    results.push({
                        name: chill.name || 'Quatt Chill',
                        data: {
                            id: chill.uuid,
                            uuid: chill.uuid,
                            cicId: credentials.cicId,
                            installationId: credentials.installationId,
                        },
                        // The Chill uses the credentials of its CiC (remoteCicId), so a Repair on
                        // the CiC also covers this device. The token copy is only there so that a
                        // downgrade to a version that reads tokens from the Chill keeps working.
                        store: {
                            chillUuid: chill.uuid,
                            remoteCicId: credentials.cicId,
                            remoteInstallationId: credentials.installationId,
                            remoteTokens: credentials.tokens,
                        },
                    });
                }
            } catch (error) {
                apiErrorOccurred = true;
                this.error('Unable to fetch Quatt Chill devices:', error);
            }
        }

        if (results.length === 0) {
            if (devicesWithRemoteControl === 0) {
                throw new Error(this.homey.__('pair.chill.noRemoteControl'));
            }
            if (apiErrorOccurred || installationHasChills) {
                throw new Error(this.homey.__('pair.chill.apiError'));
            }
            throw new Error(this.homey.__('pair.chill.noChills'));
        }

        return results;
    }
}

module.exports = QuattChillDriver;
