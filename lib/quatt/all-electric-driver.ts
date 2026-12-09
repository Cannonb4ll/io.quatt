import Homey from 'homey';
import PairSession from "homey/lib/PairSession";
import {QuattLocator} from "./locator";
import {QuattClient} from "./index";
import {isAllElectric} from "./all-electric";

interface PairDevice {
    name: string;
    data: { id: string };
    store: { address: string };
}

/** Arguments that every device flow card receives */
export interface DeviceFlowArgs {
    device: Homey.Device;
}

/** State of a trigger that fires when a value drops: the listener decides whether a threshold was crossed */
export interface DropState {
    previous: number;
    current: number;
}

/** True when the value dropped from at or above the threshold to below it */
export function droppedBelow(state: DropState, threshold: number): boolean {
    return state.previous >= threshold && state.current < threshold;
}

/**
 * Shared pairing for the All-Electric devices (HeatBattery and HeatCharger).
 *
 * Finds the CiC the same way as the Quatt driver (a network scan, or a manually entered IP address)
 * and only offers the device when the CiC reports All-Electric data.
 */
export abstract class QuattAllElectricDriver extends Homey.Driver {
    /** Name of the device as shown while pairing */
    protected abstract readonly deviceName: string;

    async onPair(session: PairSession): Promise<void> {
        let devices: PairDevice[] | null = null;
        let pairError: string | null = null;

        session.setHandler('showView', async (view: string) => {
            if (view === 'error' && pairError) {
                await session.emit('deviceError', pairError);
            }
        });

        // The handlers below work together with the shared pair views (manual_pair and error) in the same
        // way as the Quatt driver: a view change is made here, and only a failed manual pairing returns false.
        session.setHandler('list_devices', async () => {
            if (pairError) {
                await session.showView('error');
                return undefined;
            }
            if (devices === null) {
                devices = await this.discover();
            }
            if (devices.length === 0) {
                this.log('No All-Electric CiC found, showing the manual pairing view');
                await session.showView('manual_pair');
                return undefined;
            }
            return devices;
        });

        session.setHandler('manual_pair', async (data: { ipAddress?: string }) => {
            const address = String(data.ipAddress ?? '').trim();
            try {
                const hostname = await this.getLocator().getQuattHostname(address);
                if (!hostname) {
                    throw new Error(`No Quatt CiC at ${address}`);
                }
                if (!await this.hasAllElectric(address)) {
                    pairError = this.homey.__('pair.error_notAllElectric');
                    await session.showView('error');
                    return false;
                }
                devices = [this.toPairDevice(hostname, address)];
                pairError = null;
                await session.showView('list_devices');
                return undefined;
            } catch (error) {
                this.error('Manual pairing failed', error);
                pairError = this.homey.__('pair.error_notAQuattDevice');
                await session.showView('error');
                return false;
            }
        });
    }

    private get appVersion(): string {
        return String((this.homey.manifest as { version: string }).version);
    }

    private getLocator(): QuattLocator {
        return new QuattLocator((...args: unknown[]) => this.log(...args), this.appVersion);
    }

    /** Scan the network for a CiC with All-Electric data. Returns an empty list when there is none. */
    private async discover(): Promise<PairDevice[]> {
        try {
            const homeyAddress = await this.homey.cloud.getLocalAddress();
            const {ip, hostname} = await this.getLocator().quattDeviceNetworkScan(homeyAddress);
            if (!await this.hasAllElectric(ip)) {
                this.log(`CiC ${hostname} found, but it reports no All-Electric data`);
                return [];
            }
            return [this.toPairDevice(hostname, ip)];
        } catch (error) {
            this.log('Autodiscovery found no CiC', error);
            return [];
        }
    }

    private async hasAllElectric(address: string): Promise<boolean> {
        const stats = await new QuattClient(this.appVersion, address).getCicStats();
        return isAllElectric(stats);
    }

    private toPairDevice(hostname: string, address: string): PairDevice {
        return {
            name: this.deviceName,
            data: {id: hostname},
            store: {address},
        };
    }
}
