import type { SessionEpochPublisherPort, SessionEpochReader } from '../application/ports';

/** The stored epochs. */
export class FakeSessionEpoch implements SessionEpochReader {
  readonly epochs = new Map<string, number>();

  current(userId: string): Promise<number | null> {
    return Promise.resolve(this.epochs.get(userId) ?? null);
  }
}

/**
 * Publishes as the Redis script does, never lowering a value; fails for the users in `failFor`.
 * `log` orders calls across fakes.
 */
export class FakeSessionEpochPublisher implements SessionEpochPublisherPort {
  readonly published = new Map<string, number>();
  readonly failFor = new Set<string>();

  constructor(readonly log: string[] = []) {}

  publish(userId: string, epoch: number): Promise<number> {
    this.log.push('publish');
    if (this.failFor.has(userId)) return Promise.reject(new Error('Connection is closed.'));
    const next = Math.max(this.published.get(userId) ?? 0, epoch);
    this.published.set(userId, next);
    return Promise.resolve(next);
  }
}
