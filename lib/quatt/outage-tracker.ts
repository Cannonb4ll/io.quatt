/**
 * Decides when a run of failed polls is an outage rather than a hiccup.
 *
 * The Quatt cloud API regularly fails a single request (a timeout, a 5xx, a DNS blip). Marking
 * a device unavailable on each of those fills the Homey timeline with "unreachable" entries
 * that clear again on the next poll. A device only becomes unavailable once polls have kept
 * failing for both a minimum number of attempts and a minimum amount of time.
 */
export class OutageTracker {
    private consecutiveFailures = 0;
    private firstFailureAt: number | null = null;

    constructor(
        private readonly minFailures: number = 3,
        private readonly minDurationMs: number = 3 * 60 * 1000,
        private readonly now: () => number = Date.now,
    ) {
    }

    /** Record a successful poll, which ends any run of failures. */
    recordSuccess(): void {
        this.consecutiveFailures = 0;
        this.firstFailureAt = null;
    }

    /**
     * Record a failed poll.
     * @returns true once the failures add up to an outage.
     */
    recordFailure(): boolean {
        this.consecutiveFailures++;
        if (this.firstFailureAt === null) {
            this.firstFailureAt = this.now();
        }

        return this.consecutiveFailures >= this.minFailures
            && this.now() - this.firstFailureAt >= this.minDurationMs;
    }

    get failures(): number {
        return this.consecutiveFailures;
    }
}
