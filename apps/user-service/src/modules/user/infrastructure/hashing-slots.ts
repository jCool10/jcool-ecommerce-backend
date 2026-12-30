import { PasswordHasherBusyError } from '../application/ports';

/**
 * Runs at most `maxConcurrent` hashes, first come first served. A hash holds a libuv thread and a whole
 * CPU for tens of milliseconds, and every other user of that pool (DNS, token signing) waits behind it;
 * past `maxQueued` a caller is refused at once rather than after a wait it would not sit out.
 */
export class HashingSlots {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
  ) {}

  async run<T>(hash: () => Promise<T>): Promise<T> {
    await this.take();
    try {
      return await hash();
    } finally {
      this.release();
    }
  }

  private take(): Promise<void> {
    if (this.running < this.maxConcurrent) {
      this.running += 1;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxQueued) return Promise.reject(new PasswordHasherBusyError());
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  // Handed straight to the next in line, so a newcomer cannot take it in between.
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running -= 1;
  }
}
