import {QuattCredentialManager, QuattCredentials, QuattCredentialsBackend} from './credentials';
import {QuattApiError, QuattNotPairedError} from './errors';
import {QuattTokens} from './remote-api';

class FakeBackend implements QuattCredentialsBackend {
  readonly records = new Map<string, QuattCredentials>();

  async load(cicId: string): Promise<QuattCredentials | null> {
    return this.records.get(cicId) ?? null;
  }

  async save(credentials: QuattCredentials): Promise<void> {
    this.records.set(credentials.cicId, credentials);
  }
  async saveTokens(cicId: string, tokens: QuattTokens): Promise<void> {
    const current = this.records.get(cicId);
    if (current) {
      await this.save({...current, tokens});
    }
  }

}

const tokens = (idToken: string, expiresAt: number): QuattTokens => ({idToken, refreshToken: `${idToken}-refresh`, expiresAt});

describe('QuattCredentialManager', () => {
  let backend: FakeBackend;
  let refresher: jest.Mock<Promise<QuattTokens>, [QuattTokens]>;
  let now: number;
  let manager: QuattCredentialManager;

  beforeEach(() => {
    now = 1_000_000;
    backend = new FakeBackend();
    refresher = jest.fn(async (_current: QuattTokens) => tokens('fresh', now + 3_600_000));
    manager = new QuattCredentialManager(backend, refresher, () => {
    }, () => now);
  });

  const pair = (idToken: string, expiresAt: number) => {
    backend.records.set('CIC-1', {cicId: 'CIC-1', installationId: 'inst-1', tokens: tokens(idToken, expiresAt)});
  };

  it('treats a CiC without stored tokens as not paired', async () => {
    backend.records.set('CIC-1', {cicId: 'CIC-1', installationId: 'inst-1'} as QuattCredentials);
    await expect(manager.getCredentials('CIC-1')).resolves.toBeNull();
    await expect(manager.refresh('CIC-1')).rejects.toBeInstanceOf(QuattApiError);
  });

  it('refreshes an expired token and stores the result', async () => {
    pair('old', now - 1);

    const refreshed = await manager.refresh('CIC-1');

    expect(refreshed.tokens.idToken).toBe('fresh');
    expect(backend.records.get('CIC-1')?.tokens.idToken).toBe('fresh');
  });

  it('skips the refresh when the token is not expired and was not rejected', async () => {
    pair('current', now + 60_000);

    await expect(manager.refresh('CIC-1')).resolves.toMatchObject({tokens: {idToken: 'current'}});
    expect(refresher).not.toHaveBeenCalled();
  });

  it('skips the refresh when the rejected token was already replaced', async () => {
    pair('replaced', now + 60_000);

    await expect(manager.refresh('CIC-1', 'rejected')).resolves.toMatchObject({tokens: {idToken: 'replaced'}});
    expect(refresher).not.toHaveBeenCalled();
  });

  it('shares one in-flight refresh between callers', async () => {
    pair('old', now - 1);

    await Promise.all([manager.refresh('CIC-1'), manager.refresh('CIC-1'), manager.refresh('CIC-1', 'old')]);

    expect(refresher).toHaveBeenCalledTimes(1);
  });

  it('starts a new refresh after a failed one', async () => {
    pair('old', now - 1);
    refresher.mockRejectedValueOnce(new Error('network down'));

    await expect(manager.refresh('CIC-1')).rejects.toThrow('network down');
    await expect(manager.refresh('CIC-1')).resolves.toMatchObject({tokens: {idToken: 'fresh'}});
  });

  it('keeps refreshes of different CiCs apart', async () => {
    pair('old', now - 1);
    backend.records.set('CIC-2', {cicId: 'CIC-2', installationId: 'inst-2', tokens: tokens('other', now - 1)});

    await Promise.all([manager.refresh('CIC-1'), manager.refresh('CIC-2')]);

    expect(refresher).toHaveBeenCalledTimes(2);
  });

  it('never writes the installation id, so a Repair half way through keeps its installation', async () => {
    pair('old', now - 1);
    refresher.mockImplementationOnce(async () => {
      // Repair has stored the new installation id, but not its tokens yet.
      backend.records.set('CIC-1', {...backend.records.get('CIC-1')!, installationId: 'inst-after-repair'});
      return tokens('fresh', now + 3_600_000);
    });

    await manager.refresh('CIC-1');

    expect(backend.records.get('CIC-1')?.installationId).toBe('inst-after-repair');
    expect(backend.records.get('CIC-1')?.tokens.idToken).toBe('old');
  });

  it('does not bring back credentials for a CiC that was removed during the refresh', async () => {
    pair('old', now - 1);
    refresher.mockImplementationOnce(async () => {
      backend.records.delete('CIC-1');
      return tokens('fresh', now + 3_600_000);
    });

    await expect(manager.refresh('CIC-1')).rejects.toBeInstanceOf(QuattNotPairedError);
    expect(backend.records.has('CIC-1')).toBe(false);
  });

  it('gives up on a stalled refresh, so the next caller can start a new one', async () => {
    jest.useFakeTimers();
    try {
      pair('old', now - 1);
      refresher.mockReturnValueOnce(new Promise(() => {}));

      const stalled = expect(manager.refresh('CIC-1')).rejects.toThrow('timed out');
      await jest.advanceTimersByTimeAsync(QuattCredentialManager.REFRESH_TIMEOUT_MS);
      await stalled;

      await expect(manager.refresh('CIC-1')).resolves.toMatchObject({tokens: {idToken: 'fresh'}});
    } finally {
      jest.useRealTimers();
    }
  });

  describe('backoff after a refresh that did not help', () => {
    it('pauses for 1 minute, doubling up to 1 hour', () => {
      const delays: number[] = [];
      for (let i = 0; i < 8; i++) {
        manager.reportUnauthorized('CIC-1');
        let delay = 0;
        while (manager.isUnauthorizedBackoffActive('CIC-1')) {
          now += 1_000;
          delay += 1_000;
        }
        delays.push(delay / 1000);
      }

      expect(delays).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600]);
    });

    it('ends after a successful request', () => {
      manager.reportUnauthorized('CIC-1');
      manager.reportAuthorized('CIC-1');

      expect(manager.isUnauthorizedBackoffActive('CIC-1')).toBe(false);
    });

    it('ends when a Repair stores new credentials', async () => {
      manager.reportUnauthorized('CIC-1');
      await manager.saveCredentials({cicId: 'CIC-1', installationId: 'inst-1', tokens: tokens('repaired', now + 3_600_000)});

      expect(manager.isUnauthorizedBackoffActive('CIC-1')).toBe(false);
    });
  });
});
