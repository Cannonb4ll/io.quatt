import {RestClient} from 'typed-rest-client/RestClient';
import {QuattRemoteApiClient, QuattTokens} from './remote-api';
import {QuattCredentialManager, QuattCredentials, QuattCredentialsBackend} from './credentials';
import {QuattCredentialsRejectedError, QuattNotPairedError} from './errors';

jest.mock('typed-rest-client/RestClient');

const MockedRestClient = RestClient as jest.MockedClass<typeof RestClient>;

const mockGet = jest.fn();
const mockCreate = jest.fn();
const mockReplace = jest.fn();

const applyRestClientMock = () => {
  MockedRestClient.mockImplementation(() => ({
    get: mockGet,
    create: mockCreate,
    replace: mockReplace,
  } as unknown as RestClient));
};

/** Stands in for the CiC device store the app keeps the credentials in. */
class FakeBackend implements QuattCredentialsBackend {
  readonly records = new Map<string, QuattCredentials>();
  saves = 0;

  async load(cicId: string): Promise<QuattCredentials | null> {
    return this.records.get(cicId) ?? null;
  }

  async save(credentials: QuattCredentials): Promise<void> {
    this.saves++;
    this.records.set(credentials.cicId, credentials);
  }
  async saveTokens(cicId: string, tokens: QuattTokens): Promise<void> {
    const current = this.records.get(cicId);
    if (current) {
      await this.save({...current, tokens});
    }
  }

}

/** Mimics typed-rest-client, which rejects with an Error carrying a statusCode. */
const httpError = (statusCode: number): Error => {
  const error = new Error(`Failed request: (${statusCode})`);
  (error as any).statusCode = statusCode;
  return error;
};

const refreshResponse = (idToken: string) => ({
  statusCode: 200,
  result: {
    id_token: idToken,
    refresh_token: 'refresh-token',
    expires_in: '3600',
  },
});

const chillsResponse = {
  statusCode: 200,
  result: {chills: [{uuid: 'chill-1', name: 'Quatt Chill'}]},
};

const validTokens = (): QuattTokens => ({
  idToken: 'valid-id-token',
  refreshToken: 'refresh-token',
  expiresAt: Date.now() + 3_600_000,
});

const expiredTokens = (): QuattTokens => ({
  idToken: 'expired-id-token',
  refreshToken: 'refresh-token',
  expiresAt: Date.now() - 1_000,
});

const repairedTokens = (): QuattTokens => ({
  idToken: 'repaired-id-token',
  refreshToken: 'repaired-refresh-token',
  expiresAt: Date.now() + 3_600_000,
});

const authHeaderOf = (call: any[]): string => call[call.length - 1].additionalHeaders.Authorization;

describe('QuattRemoteApiClient', () => {
  let backend: FakeBackend;
  let manager: QuattCredentialManager;

  beforeEach(() => {
    // mockReset, unlike clearAllMocks, also drops implementations such as mockResolvedValue,
    // so no test depends on what an earlier one left behind.
    mockGet.mockReset();
    mockCreate.mockReset();
    mockReplace.mockReset();
    MockedRestClient.mockReset();
    applyRestClientMock();

    backend = new FakeBackend();
    const tokenClient = new QuattRemoteApiClient('1.0.0');
    manager = new QuattCredentialManager(backend, (tokens) => tokenClient.requestFreshTokens(tokens));
  });

  const pair = (cicId: string, tokens: QuattTokens, installationId = 'inst-1') => {
    backend.records.set(cicId, {cicId, installationId, tokens});
  };

  const clientFor = (cicId: string) => new QuattRemoteApiClient('1.0.0', manager.sourceFor(cicId));

  describe('recovering from a rejected token', () => {
    it('refreshes and retries once when the API answers 401', async () => {
      pair('CIC-1', validTokens());
      const client = clientFor('CIC-1');

      // The token has not expired locally, but the server rejects it anyway.
      mockGet
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValueOnce(chillsResponse);
      mockCreate.mockResolvedValueOnce(refreshResponse('recovered-id-token'));

      await expect(client.getChills()).resolves.toEqual([{uuid: 'chill-1', name: 'Quatt Chill'}]);

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockGet).toHaveBeenCalledTimes(2);
      expect(authHeaderOf(mockGet.mock.calls[0])).toBe('Bearer valid-id-token');
      expect(authHeaderOf(mockGet.mock.calls[1])).toBe('Bearer recovered-id-token');
    });

    it('stores the recovered token on the CiC so other devices pick it up', async () => {
      pair('CIC-1', validTokens());

      mockGet
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValueOnce(chillsResponse);
      mockCreate.mockResolvedValueOnce(refreshResponse('recovered-id-token'));

      await clientFor('CIC-1').getChills();

      expect(backend.records.get('CIC-1')?.tokens.idToken).toBe('recovered-id-token');
    });

    it('retries a rejected write as well', async () => {
      pair('CIC-1', validTokens());

      mockReplace
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValueOnce({statusCode: 200, result: {}});
      mockCreate.mockResolvedValueOnce(refreshResponse('recovered-id-token'));

      await expect(clientFor('CIC-1').updateCicSettings({dayMaxSoundLevel: '45'})).resolves.toBe(true);
      expect(mockReplace).toHaveBeenCalledTimes(2);
    });

    it('gives up after one retry rather than looping', async () => {
      pair('CIC-1', validTokens());

      mockGet.mockRejectedValue(httpError(401));
      mockCreate.mockResolvedValueOnce(refreshResponse('still-rejected'));

      await expect(clientFor('CIC-1').getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);
      expect(mockGet).toHaveBeenCalledTimes(2);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('stops refreshing on every poll while the identity stays rejected', async () => {
      pair('CIC-1', validTokens());
      const client = clientFor('CIC-1');

      mockGet.mockRejectedValue(httpError(401));
      mockCreate.mockResolvedValue(refreshResponse('still-rejected'));

      await expect(client.getChills()).rejects.toThrow();
      const savesAfterFirstPoll = backend.saves;

      // Later polls inside the backoff window go straight to the API and fail, without
      // another refresh or another write to the store.
      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);
      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(backend.saves).toBe(savesAfterFirstPoll);
      expect(mockGet).toHaveBeenCalledTimes(4);
    });

    it('reports a refresh token the token endpoint turns down as rejected credentials', async () => {
      pair('CIC-1', validTokens());
      const client = clientFor('CIC-1');

      mockGet.mockRejectedValue(httpError(401));
      mockCreate.mockRejectedValue(httpError(400));

      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);
      // The next polls fall inside the backoff, so the token endpoint isn't called again.
      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);
      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);

      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('backs off the refresh of an expired token that the token endpoint turns down', async () => {
      pair('CIC-1', expiredTokens());
      const client = clientFor('CIC-1');

      mockCreate.mockRejectedValue(httpError(400));

      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);
      await expect(client.getChills()).rejects.toBeInstanceOf(QuattCredentialsRejectedError);

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('does not refresh on a 403, which can be a forbidden action', async () => {
      pair('CIC-1', validTokens());

      mockCreate.mockRejectedValueOnce(httpError(403));

      await expect(clientFor('CIC-1').updateChillAction('chill-1', {type: 'SET_ON_OFF', on: true})).rejects.toThrow();
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('does not refresh on errors that are not auth failures', async () => {
      pair('CIC-1', validTokens());

      mockGet.mockRejectedValue(httpError(500));

      await expect(clientFor('CIC-1').getChills()).rejects.toThrow();
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockGet).toHaveBeenCalledTimes(1);
    });

    it('reports a CiC without credentials as not paired', async () => {
      await expect(clientFor('CIC-unknown').getChills()).rejects.toBeInstanceOf(QuattNotPairedError);
      expect(mockGet).not.toHaveBeenCalled();
    });
  });

  describe('sharing credentials between devices', () => {
    it('refreshes only once when two devices act concurrently', async () => {
      pair('CIC-1', expiredTokens());
      const cic = clientFor('CIC-1');
      const chill = clientFor('CIC-1');

      mockCreate.mockResolvedValue(refreshResponse('single-refresh'));
      mockGet.mockResolvedValue(chillsResponse);

      await Promise.all([cic.getChills(), chill.getChills()]);

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(authHeaderOf(mockGet.mock.calls[0])).toBe('Bearer single-refresh');
      expect(authHeaderOf(mockGet.mock.calls[1])).toBe('Bearer single-refresh');
    });

    it('spends the refresh token only once when two devices are rejected at the same time', async () => {
      pair('CIC-1', validTokens());
      const cic = clientFor('CIC-1');
      const chill = clientFor('CIC-1');

      mockGet
        .mockRejectedValueOnce(httpError(401))
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValue(chillsResponse);
      mockCreate.mockResolvedValue(refreshResponse('recovered-once'));

      await Promise.all([cic.getChills(), chill.getChills()]);

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(authHeaderOf(mockGet.mock.calls[2])).toBe('Bearer recovered-once');
      expect(authHeaderOf(mockGet.mock.calls[3])).toBe('Bearer recovered-once');
    });

    it('uses the token and installation id a repair stored, from one record', async () => {
      pair('CIC-1', validTokens());
      const client = clientFor('CIC-1');

      pair('CIC-1', repairedTokens(), 'inst-after-repair');
      mockGet.mockResolvedValue(chillsResponse);

      await client.getChills();

      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockGet.mock.calls[0][0]).toContain('/me/installation/inst-after-repair/devices/chills');
      expect(authHeaderOf(mockGet.mock.calls[0])).toBe('Bearer repaired-id-token');
    });

    it('retries against the installation of a repair that landed during the refresh', async () => {
      pair('CIC-1', validTokens());
      const client = clientFor('CIC-1');

      let finishRefresh!: (response: unknown) => void;
      mockGet
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValueOnce(chillsResponse);
      mockCreate.mockReturnValueOnce(new Promise((resolve) => {
        finishRefresh = resolve;
      }));

      const call = client.getChills();
      await new Promise((resolve) => setImmediate(resolve));

      await manager.saveCredentials({cicId: 'CIC-1', installationId: 'inst-after-repair', tokens: repairedTokens()});
      finishRefresh(refreshResponse('stale-refresh-of-old-identity'));
      await call;

      expect(backend.records.get('CIC-1')?.tokens.idToken).toBe('repaired-id-token');
      expect(mockGet.mock.calls[1][0]).toContain('/me/installation/inst-after-repair/devices/chills');
      expect(authHeaderOf(mockGet.mock.calls[1])).toBe('Bearer repaired-id-token');
    });
  });
});
