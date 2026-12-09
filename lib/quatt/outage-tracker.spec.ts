import {OutageTracker} from './outage-tracker';

describe('OutageTracker', () => {
  let now: number;
  let tracker: OutageTracker;

  beforeEach(() => {
    now = 0;
    tracker = new OutageTracker(3, 180_000, () => now);
  });

  it('ignores a single failed poll', () => {
    expect(tracker.recordFailure()).toBe(false);
  });

  it('needs enough failures, not just enough time', () => {
    tracker.recordFailure();
    now += 600_000;
    expect(tracker.recordFailure()).toBe(false);
    expect(tracker.recordFailure()).toBe(true);
  });

  it('needs enough time, not just enough failures', () => {
    for (let i = 0; i < 5; i++) {
      now += 30_000;
      expect(tracker.recordFailure()).toBe(false);
    }
    now += 60_000;
    expect(tracker.recordFailure()).toBe(true);
  });

  it('starts over after a successful poll', () => {
    tracker.recordFailure();
    now += 200_000;
    tracker.recordFailure();
    tracker.recordSuccess();
    now += 10_000;
    expect(tracker.recordFailure()).toBe(false);
    expect(tracker.failures).toBe(1);
  });
});
