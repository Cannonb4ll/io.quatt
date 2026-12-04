import {Socket} from "net";
import {QuattClient} from "./index";

interface QuattDeviceDetails {
    ip: string;
    hostname: string;
}


export class QuattLocator {
    private readonly logger: (...args: any[]) => void;
    private readonly appVersion: string;

    constructor(logger: (...args: any[]) => void, appVersion: string) {
        this.logger = logger;
        this.appVersion = appVersion;
    }

    /**
     * As the Quatt CiC doesn't broadcast its presence through mDNS, nor via SSDP, we need to discover it via MAC address ranges.
     * However, I've used the MAC address discovery strategy in the past, with all the MAC address prefixes as defined for Sunplus technologies (that's probably the manufacturer of the network card used in the Quatt CiC) (as defined here: https://udger.com/resources/mac-address-vendor-detail?name=sunplus_technology_co-ltd), but one day it stopped detecting the Quatt CiC.
     *
     * Therefore, I've setup a simple network scan, which scans the local network for the Quatt CiC, by trying to connect to port 8080 on all IP addresses in the local subnet. If the port is open, we try to fetch data from the candidate device, and if that succeeds, we assume it's the Quatt CiC.
     */
    async quattDeviceNetworkScan(subnet: string): Promise<QuattDeviceDetails> {
        let lan = subnet.split('.').slice(0, 3).join('.');
        this.logger(`[QuattHelper] autodiscovering Quatt device on local network, using LAN subnet:`, lan);

        const foundDevices = await this.scanSubnet(lan);

        if (foundDevices.length > 0) {
            return foundDevices[0];
        } else {
            this.logger('No Quatt device found on the local network');
            throw new Error('No Quatt device found on the local network');
        }
    }

    /**
     * Probe port 8080 on every address of the /24 and ask each open one for its CiC hostname.
     * Resolves once every probe, including the follow-up data.json request, has settled.
     */
    private async scanSubnet(lan: string): Promise<QuattDeviceDetails[]> {
        const probes: Promise<QuattDeviceDetails | null>[] = [];
        for (let i = 1; i <= 255; i++) {
            probes.push(this.probeHost(`${lan}.${i}`));
        }

        const results = await Promise.all(probes);
        return results.filter((result): result is QuattDeviceDetails => result !== null);
    }

    private async probeHost(host: string): Promise<QuattDeviceDetails | null> {
        const portOpen = await new Promise<boolean>((resolve) => {
            const socket = new Socket();
            let open = false;

            socket.setTimeout(1500); // If no response, assume port is not listening
            socket.on('connect', () => {
                open = true;
                socket.end();
            });
            socket.on('timeout', () => socket.destroy());
            socket.on('error', () => socket.destroy());
            // 'close' fires exactly once, after connect, error or timeout alike
            socket.on('close', () => resolve(open));

            socket.connect(8080, host);
        });

        if (!portOpen) {
            return null;
        }

        try {
            const hostname = await this.getQuattHostname(host);
            return hostname !== undefined ? {ip: host, hostname} : null;
        } catch (error) {
            // Not a Quatt device or unreachable
            return null;
        }
    }

    async getQuattHostname(address: string) {
        let client = new QuattClient(this.appVersion, address);
        let stats = await client.getCicStats();

        return stats?.system.hostName
    }

    /**
     * Scan the network for a specific Quatt CiC by hostname
     * This is useful when you have multiple CiCs and need to find the correct one after IP change
     */
    async findQuattByHostname(subnet: string, targetHostname: string): Promise<QuattDeviceDetails | null> {
        let lan = subnet.split('.').slice(0, 3).join('.');
        this.logger(`[QuattHelper] Searching for specific CiC with hostname ${targetHostname} on subnet:`, lan);

        const foundDevices = await this.scanSubnet(lan);
        for (const device of foundDevices) {
            this.logger(`[QuattHelper] Found CiC at ${device.ip} with hostname: ${device.hostname}`);
        }

        // Find the device with matching hostname
        const matchingDevice = foundDevices.find(device => device.hostname === targetHostname);

        if (matchingDevice) {
            this.logger(`[QuattHelper] Found matching CiC: ${matchingDevice.hostname} at ${matchingDevice.ip}`);
            return matchingDevice;
        } else {
            this.logger(`[QuattHelper] No CiC found with hostname ${targetHostname}. Found ${foundDevices.length} other CiC(s).`);
            return null;
        }
    }
}
