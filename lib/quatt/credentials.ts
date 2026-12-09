import {QuattApiError, QuattCredentialsRejectedError, QuattNotPairedError} from './errors';
import {QuattTokens} from './remote-api';

export interface QuattCredentials {
    cicId: string;
    installationId: string;
    tokens: QuattTokens;
}

/**
 * Where the credentials for a CiC are kept. The app stores them in the CiC device's own
 * store: unlike app settings, a device store can't be read through the Web API (from
 * HomeyScript, for example), and deleting the CiC device removes them, which cuts off
 * remote access for the Chills of that installation as well.
 */
export interface QuattCredentialsBackend {
    load(cicId: string): Promise<QuattCredentials | null>;

    /** Store a whole new identity, from a (re)pair. */
    save(credentials: QuattCredentials): Promise<void>;

    /**
     * Store refreshed tokens only. A refresh never writes the installation id, so it can't put
     * back the installation of an identity that a Repair is replacing at the same moment.
     */
    saveTokens(cicId: string, tokens: QuattTokens): Promise<void>;
}

/** Exchanges a refresh token for fresh tokens. */
export type QuattTokenRefresher = (tokens: QuattTokens) => Promise<QuattTokens>;

/**
 * The view of one CiC's credentials that a QuattRemoteApiClient works with.
 */
export interface QuattCredentialSource {
    getCredentials(): Promise<QuattCredentials | null>;

    /**
     * @param rejectedIdToken the id token the API just rejected with a 401. Without it, the
     *                        refresh only happens when the stored token has expired.
     */
    refresh(rejectedIdToken?: string): Promise<QuattCredentials>;

    /** Whether 401-driven refreshes are paused after earlier ones did not help. */
    isUnauthorizedBackoffActive(): boolean;

    reportAuthorized(): void;

    reportUnauthorized(): void;
}

/** The app exposes the one QuattCredentialManager to its drivers and devices. */
export interface QuattCredentialsProvider {
    credentials: QuattCredentialManager;
}

interface AuthFailureState {
    count: number;
    until: number;
}

/**
 * One instance per app, shared by the CiC and every Chill device.
 *
 * All refreshes for a CiC go through a single in-flight promise, so devices that need a
 * fresh token at the same time share one refresh instead of each spending the refresh token.
 */
export class QuattCredentialManager {
    static readonly UNAUTHORIZED_BACKOFF_MIN_MS = 60 * 1000;
    static readonly UNAUTHORIZED_BACKOFF_MAX_MS = 60 * 60 * 1000;
    static readonly REFRESH_TIMEOUT_MS = 15 * 1000;

    private readonly inflightRefreshes = new Map<string, Promise<QuattCredentials>>();
    private readonly authFailures = new Map<string, AuthFailureState>();

    constructor(
        private readonly backend: QuattCredentialsBackend,
        private readonly refresher: QuattTokenRefresher,
        private readonly logger: (...args: any[]) => void = () => {
        },
        private readonly now: () => number = Date.now,
        private readonly refreshTimeoutMs: number = QuattCredentialManager.REFRESH_TIMEOUT_MS,
    ) {
    }

    async getCredentials(cicId: string): Promise<QuattCredentials | null> {
        const credentials = await this.backend.load(cicId);
        if (!credentials || !credentials.tokens || !credentials.installationId) {
            return null;
        }
        return credentials;
    }

    /** Store credentials from a (re)pair, which also lifts any backoff for that CiC. */
    async saveCredentials(credentials: QuattCredentials): Promise<void> {
        await this.backend.save(credentials);
        this.authFailures.delete(credentials.cicId);
        this.logger(`[QuattCredentials] Stored credentials for CiC ${credentials.cicId}`);
    }

    /**
     * Refresh the tokens of a CiC. While refreshes are paused after a rejection (see
     * reportUnauthorized), this fails with QuattCredentialsRejectedError without calling the
     * token endpoint, whether the refresh was asked for after a 401 or because the token expired.
     */
    refresh(cicId: string, rejectedIdToken?: string): Promise<QuattCredentials> {
        const running = this.inflightRefreshes.get(cicId);
        if (running) {
            return running;
        }
        if (this.isUnauthorizedBackoffActive(cicId)) {
            return Promise.reject(new QuattCredentialsRejectedError());
        }

        const refresh = this.doRefresh(cicId, rejectedIdToken).finally(() => {
            this.inflightRefreshes.delete(cicId);
        });
        this.inflightRefreshes.set(cicId, refresh);
        return refresh;
    }

    private async doRefresh(cicId: string, rejectedIdToken?: string): Promise<QuattCredentials> {
        const current = await this.getCredentials(cicId);
        if (!current) {
            throw new QuattNotPairedError(`No Quatt remote credentials for CiC ${cicId}`);
        }

        // A refresh that finished just before this one was asked for already did the work.
        const stillValid = rejectedIdToken !== undefined
            ? current.tokens.idToken !== rejectedIdToken
            : this.now() < current.tokens.expiresAt;
        if (stillValid) {
            return current;
        }

        let tokens: QuattTokens;
        try {
            tokens = await this.withTimeout(this.refresher(current.tokens));
        } catch (error) {
            if (!QuattCredentialManager.isRejectedRefresh(error)) {
                throw error;
            }

            // A Repair during this refresh replaced the refresh token that was just turned down.
            const latest = await this.getCredentials(cicId);
            if (latest && latest.tokens.refreshToken !== current.tokens.refreshToken) {
                return latest;
            }

            // The token endpoint turned the refresh token down, for example with a 400
            // INVALID_REFRESH_TOKEN once the anonymous user is gone. Trying again on the next
            // poll won't help, so this pauses refreshes like a request rejected after a refresh.
            // It runs once per refresh, also when several devices wait for it.
            this.reportUnauthorized(cicId);
            throw new QuattCredentialsRejectedError();
        }

        // A Repair doesn't wait for a refresh. If one stored a new identity while ours was in
        // flight, the new identity wins: writing our result would undo the Repair. And if the
        // CiC was removed meanwhile, its credentials must not come back.
        const latest = await this.getCredentials(cicId);
        if (!latest) {
            throw new QuattNotPairedError(`No Quatt remote credentials for CiC ${cicId}`);
        }
        if (latest.tokens.idToken !== current.tokens.idToken || latest.installationId !== current.installationId) {
            return latest;
        }

        await this.backend.saveTokens(cicId, tokens);
        return {...current, tokens};
    }

    /**
     * Bound the refresh, so a stalled request can't hold up every device of this CiC until the
     * socket times out minutes later. Everyone waiting gets the error, and the next request
     * starts a new refresh.
     */
    private async withTimeout<T>(promise: Promise<T>): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new QuattApiError(`Token refresh timed out after ${this.refreshTimeoutMs / 1000}s`)),
                this.refreshTimeoutMs
            );
        });

        try {
            return await Promise.race([promise, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * typed-rest-client rejects a response over 299 with an Error carrying a statusCode. The
     * token endpoint answers 400 for a refresh token that is invalid, expired or belongs to a
     * deleted or disabled user, and 401/403 when it refuses the request outright.
     */
    private static isRejectedRefresh(error: unknown): boolean {
        const statusCode = (error as { statusCode?: number } | null)?.statusCode;
        return statusCode === 400 || statusCode === 401 || statusCode === 403;
    }

    isUnauthorizedBackoffActive(cicId: string): boolean {
        const state = this.authFailures.get(cicId);
        return state !== undefined && this.now() < state.until;
    }

    reportAuthorized(cicId: string): void {
        this.authFailures.delete(cicId);
    }

    /**
     * Called when a request is still rejected after a refresh, or when the token endpoint
     * turns the refresh token down. Either way the identity itself is no longer valid (for
     * example, unpaired server-side) and refreshing again won't help, so refreshes pause for
     * 1 minute, doubling up to 1 hour, until a request succeeds or a Repair stores new
     * credentials.
     */
    reportUnauthorized(cicId: string): void {
        const count = (this.authFailures.get(cicId)?.count ?? 0) + 1;
        const delay = Math.min(
            QuattCredentialManager.UNAUTHORIZED_BACKOFF_MIN_MS * Math.pow(2, count - 1),
            QuattCredentialManager.UNAUTHORIZED_BACKOFF_MAX_MS,
        );
        this.authFailures.set(cicId, {count, until: this.now() + delay});
        this.logger(`[QuattCredentials] CiC ${cicId} was rejected, pausing token refreshes for ${delay / 1000}s. Run Repair on the CiC if this persists.`);
    }

    sourceFor(cicId: string): QuattCredentialSource {
        return {
            getCredentials: () => this.getCredentials(cicId),
            refresh: (rejectedIdToken?: string) => this.refresh(cicId, rejectedIdToken),
            isUnauthorizedBackoffActive: () => this.isUnauthorizedBackoffActive(cicId),
            reportAuthorized: () => this.reportAuthorized(cicId),
            reportUnauthorized: () => this.reportUnauthorized(cicId),
        };
    }
}
