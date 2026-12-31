import { v7 } from 'uuid';

/**
 * Mints row ids in this process. Ids rise within the process, also across a clock that steps back. Between
 * processes only their time prefix orders them, so a query that needs an order sorts by a timestamp first.
 *
 * `v7()` takes no options here: with any, the library drops the state that keeps ids rising. `mint` is
 * asynchronous because the ports it stands behind are; `next` is for scripts, which have no port.
 */
export class UuidV7Generator {
  next(): string {
    return v7();
  }

  mint(count = 1): Promise<string[]> {
    return Promise.resolve(Array.from({ length: count }, () => this.next()));
  }
}
