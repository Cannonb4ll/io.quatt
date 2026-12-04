import {CicStats} from "./cic-stats";
import {RestClient} from "typed-rest-client/RestClient";
import { QuattApiError, QuattNetworkError } from './errors';

export { QuattRemoteApiClient, QuattTokens, QuattRemoteSettings, QuattChill, QuattChillAction, QuattChillFanMode, QuattChillMode } from './remote-api';
export { QuattApiError, QuattCredentialsRejectedError, QuattNotPairedError } from './errors';
export { QuattCredentialManager, QuattCredentials, QuattCredentialsBackend, QuattCredentialsProvider, QuattCredentialSource, QuattTokenRefresher } from './credentials';

type OptionalCicStats = CicStats | null;

/*
 * Look at https://www.pluralsight.com/tech-blog/taming-dynamic-data-in-typescript/ for a way to make this class more type-safe
 * in terms of converting the data from the Quatt CiC to the CicStats interface.
 */
export class QuattClient {
    private readonly appVersion: string;
    private deviceAddress: string;
    private client: RestClient;

    private readonly dataJson: string = "beta/feed/data.json";
    private readonly port: number = 8080;
    private readonly timeoutMs: number = 5000;

    constructor(appVersion: string, deviceAddress: string) {
        this.appVersion = appVersion;
        this.deviceAddress = deviceAddress;
        // socketTimeout makes the underlying request give up too, instead of lingering for
        // typed-rest-client's 3 minute default after our own timeout below has already fired.
        this.client = new RestClient(`Homey Quatt App/${this.appVersion}`, undefined, undefined, {socketTimeout: this.timeoutMs});
    }

    setDeviceAddress(deviceAddress: string) {
        this.deviceAddress = deviceAddress;
    }

    async getCicStats(): Promise<OptionalCicStats> {
        const url = `http://${this.deviceAddress}:${this.port}/${this.dataJson}`;
        let timer: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new QuattNetworkError(`Connection to ${this.deviceAddress} timed out after ${this.timeoutMs / 1000} seconds`)),
                this.timeoutMs
            );
        });

        let response;
        try {
            response = await Promise.race([this.client.get<OptionalCicStats>(url), timeoutPromise]);
        } catch (error) {
            if (error instanceof QuattApiError) {
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            // typed-rest-client rejects HTTP error statuses with a statusCode: the CiC did answer.
            if (typeof (error as {statusCode?: unknown})?.statusCode === 'number') {
                throw new QuattApiError(`Failed to fetch data from ${this.deviceAddress}: ${message}`);
            }
            throw new QuattNetworkError(`Failed to reach ${this.deviceAddress}: ${message}`);
        } finally {
            clearTimeout(timer);
        }

        if (response.statusCode != 200) {
            throw new QuattApiError(`Failed to fetch data from ${this.deviceAddress}: Status code ${response.statusCode}`);
        }

        const result = response.result;

        if (result !== null) {
            result.qc.supervisoryControlMode = parseInt(result.qc.supervisoryControlMode) >= 100 ? '100' : result.qc.supervisoryControlMode.toString();
            result.hp1.getMainWorkingMode = result.hp1.getMainWorkingMode.toString();

            if (result.hp2 && result.hp2.getMainWorkingMode !== null) {
                result.hp2.getMainWorkingMode = result.hp2.getMainWorkingMode.toString();
            }
        }

        return result;
    }
}
