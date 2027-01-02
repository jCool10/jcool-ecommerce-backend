import { stat } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { CacheRegionBusyError, SourceWaitLimiter } from './source-wait-limiter';

const LIMIT = 24;
const CROWD = LIMIT * 2;

// Real timers and real I/O: what is under test is the order the event loop gets to them in.
describe('SourceWaitLimiter', () => {
  const crowdOn = (limiter: SourceWaitLimiter, lookup: () => Promise<unknown>) =>
    Array.from({ length: CROWD }, () => limiter.run('availability', LIMIT, 'hot', lookup));

  it('keeps the crowd through a stall of this process that outlasts the grace', async () => {
    // One operation, so its answer has arrived by the end of the stall and only waits to be read.
    const lookup = vi.fn(() => stat(__filename));
    const crowd = crowdOn(new SourceWaitLimiter(), lookup);

    const stalledUntil = Date.now() + 200;
    while (Date.now() < stalledUntil);

    const outcomes = await Promise.allSettled(crowd);
    expect(outcomes.filter(({ status }) => status === 'rejected')).toEqual([]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('keeps the crowd while another replica takes a few polls of the lock to answer', async () => {
    const crowd = crowdOn(new SourceWaitLimiter(), () => new Promise((resolve) => setTimeout(resolve, 70)));

    const outcomes = await Promise.allSettled(crowd);
    expect(outcomes.filter(({ status }) => status === 'rejected')).toEqual([]);
  });

  it('sends away all but the limit once the lookup hangs, and takes a new key again when it ends', async () => {
    const limiter = new SourceWaitLimiter();
    let finish = (_value: string) => {};
    const crowd = crowdOn(limiter, () => new Promise<string>((resolve) => (finish = resolve)));
    const refused: unknown[] = [];
    for (const reader of crowd) reader.catch((error: unknown) => refused.push(error));

    await vi.waitFor(() => expect(refused).toHaveLength(CROWD - LIMIT));
    expect(refused.every((error) => error instanceof CacheRegionBusyError)).toBe(true);

    finish('late');
    const outcomes = await Promise.allSettled(crowd);
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(LIMIT);
    await expect(limiter.run('availability', 1, 'other', () => Promise.resolve('next'))).resolves.toBe('next');
  });
});
