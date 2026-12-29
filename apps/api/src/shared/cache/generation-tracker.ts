import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CacheService } from './cache.service';

interface KnownGeneration {
  value: string;
  expiresAt: number;
}

/**
 * The generation that is part of a family of cache keys: changing it retires them all. Compare one
 * only for equality. A value is never handed out twice, so when Redis loses a change the older
 * generation can come back until its entries expire, but no generation ever names two contents.
 *
 * With the local cache on, a generation is remembered for `CACHE_L1_GENERATION_TTL_MS`, and that (or
 * the time one read of it takes, if longer) is how long another replica may keep answering from the
 * generation an admin write just retired.
 */
@Injectable()
export class GenerationTracker {
  private readonly ttlMs: number;
  private readonly known = new Map<string, KnownGeneration>();
  private readonly pending = new Map<string, Promise<string | null>>();
  /** Keys with a change Redis has not confirmed. */
  private readonly owed = new Set<string>();

  constructor(
    private readonly cache: CacheService,
    config: ConfigService,
  ) {
    this.ttlMs = config.getOrThrow<boolean>('cache.l1Enabled')
      ? config.getOrThrow<number>('cache.l1GenerationTtlMs')
      : 0;
  }

  /** `null` means there is none to trust: read the source, and cache nothing under a made-up generation. */
  async current(key: string): Promise<string | null> {
    if (this.ttlMs === 0 && !this.owed.has(key)) return this.cache.readOrCreate(key, randomPart());

    const known = this.known.get(key);
    if (known && Date.now() < known.expiresAt) return known.value;
    return this.pending.get(key) ?? this.ask(key);
  }

  /**
   * Call after the write has committed. `false` means Redis did not confirm the change: this process
   * then tries again on every read and answers from the source until it succeeds, while the others
   * keep the old entries.
   */
  async renew(key: string): Promise<boolean> {
    this.known.delete(key);
    this.owed.add(key);
    return (await this.ask(key)) !== null;
  }

  private ask(key: string): Promise<string | null> {
    const sentAt = Date.now();
    const answer = this.owed.has(key)
      ? this.cache.replaceStamped(key, randomPart())
      : this.cache.readOrCreate(key, randomPart());
    const settled = answer.then((value) => {
      // Overtaken by a later change, whose own answer is the one to keep.
      if (this.pending.get(key) !== settled) return value;
      this.pending.delete(key);
      if (value === null) {
        this.known.delete(key);
      } else {
        this.owed.delete(key);
        this.known.set(key, { value, expiresAt: sentAt + this.ttlMs });
      }
      return value;
    });
    this.pending.set(key, settled);
    return settled;
  }
}

function randomPart(): string {
  return randomBytes(8).toString('hex');
}
