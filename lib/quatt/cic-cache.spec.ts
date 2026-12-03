import * as fs from 'fs';
import * as path from 'path';
import {RestClient} from 'typed-rest-client/RestClient';
import {CicStatsCache} from './cic-cache';

jest.mock('typed-rest-client/RestClient');

const ADDRESS = '192.168.1.20';
const payload = fs.readFileSync(path.join(__dirname, '../../examples/all-electric-duo-payload.json'), 'utf8');

const mockGet = jest.fn();
(RestClient as jest.MockedClass<typeof RestClient>).mockImplementation(() => ({get: mockGet}) as unknown as RestClient);

/** Let the CiC answer with a fresh copy of the example payload */
function answer(): void {
    mockGet.mockImplementation(async () => ({statusCode: 200, result: JSON.parse(payload) as unknown}));
}

describe('CicStatsCache', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockGet.mockReset();
        answer();
    });

    afterEach(() => {
        CicStatsCache.forget(ADDRESS);
        jest.useRealTimers();
    });

    it('shares one request between callers that ask at the same time', async () => {
        const [first, second] = await Promise.all([
            CicStatsCache.get('1.0.0', ADDRESS),
            CicStatsCache.get('1.0.0', ADDRESS),
        ]);

        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(mockGet).toHaveBeenCalledWith(`http://${ADDRESS}:8080/beta/feed/data.json`);
        expect(first).toBe(second);
        expect(first?.hb?.showerMinutes).toBe(44);
    });

    it('reuses a reading until it is older than the maximum age', async () => {
        await CicStatsCache.get('1.0.0', ADDRESS, 1500);
        jest.advanceTimersByTime(1500);
        await CicStatsCache.get('1.0.0', ADDRESS, 1500);
        expect(mockGet).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(1);
        await CicStatsCache.get('1.0.0', ADDRESS, 1500);
        expect(mockGet).toHaveBeenCalledTimes(2);
    });

    it('passes a failed request to every caller and asks again the next time', async () => {
        mockGet.mockRejectedValue(new Error('connect ECONNREFUSED'));
        const results = await Promise.allSettled([
            CicStatsCache.get('1.0.0', ADDRESS),
            CicStatsCache.get('1.0.0', ADDRESS),
        ]);
        expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
        expect(mockGet).toHaveBeenCalledTimes(1);

        answer();
        const stats = await CicStatsCache.get('1.0.0', ADDRESS);
        expect(stats?.system.hostName).toBe('CIC-00000000-0000-0000-0000-000000000000');
        expect(mockGet).toHaveBeenCalledTimes(2);
    });

    it('asks again after the address has been forgotten', async () => {
        await CicStatsCache.get('1.0.0', ADDRESS);
        CicStatsCache.forget(ADDRESS);
        await CicStatsCache.get('1.0.0', ADDRESS);
        expect(mockGet).toHaveBeenCalledTimes(2);
    });
});
