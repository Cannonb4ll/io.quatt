import {QuattClient} from "./index";
import {CicStats} from "./cic-stats";

interface CacheEntry {
    client: QuattClient;
    stats: CicStats | null;
    fetchedAt: number;
    inFlight: Promise<CicStats | null> | null;
}

/**
 * Shares readings of the local CiC feed between devices that poll the same CiC
 * (HeatBattery and HeatCharger), so the CiC is not asked twice for the same data.
 */
export class CicStatsCache {
    private static entries = new Map<string, CacheEntry>();

    /**
     * Get the latest reading of the CiC at this address. A reading younger than maxAgeMs is reused,
     * and callers that ask while a request is running share that request.
     */
    static async get(appVersion: string, address: string, maxAgeMs = 2000): Promise<CicStats | null> {
        let entry = this.entries.get(address);
        if (!entry) {
            entry = {client: new QuattClient(appVersion, address), stats: null, fetchedAt: 0, inFlight: null};
            this.entries.set(address, entry);
        }
        if (entry.stats && Date.now() - entry.fetchedAt <= maxAgeMs) {
            return entry.stats;
        }
        if (!entry.inFlight) {
            const current = entry;
            current.inFlight = current.client.getCicStats()
                .then((stats) => {
                    current.stats = stats;
                    current.fetchedAt = Date.now();
                    return stats;
                })
                .finally(() => {
                    current.inFlight = null;
                });
        }
        return entry.inFlight;
    }

    /** Forget the CiC at this address, for example after it moved to another address */
    static forget(address: string): void {
        this.entries.delete(address);
    }
}
