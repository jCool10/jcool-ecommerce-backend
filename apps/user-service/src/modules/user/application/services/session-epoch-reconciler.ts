import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { durationToMs, toError } from '@jcool/kernel';
import {
  REVOKED_SESSIONS,
  type RevokedSession,
  type RevokedSessionsPort,
  type EpochChange,
  SESSION_EPOCH_CHANGES,
  SESSION_EPOCH_PUBLISHER,
  type SessionEpochChangesPort,
  type SessionEpochPublisherPort,
  TOKEN_DENYLIST,
  type TokenDenylistPort,
} from '../ports';
import { sessionDenylistExpiry } from '../session-denylist-expiry';

// Covers a restart: bumps whose publish died with the previous process. A longer access TTL widens
// it, since a missed bump matters for as long as a token minted before it is still accepted.
const MIN_FIRST_PASS_LOOKBACK_MS = 15 * 60_000;
// `updated_at` and `revoked_at` are stamped by whichever clock wrote them, app or database; this
// absorbs the skew.
const OVERLAP_MS = 30_000;
const PAGE_SIZE = 500;

const LOG_CONTEXT = 'SessionEpochReconciler';

/**
 * Republishes every revocation the database holds since the last clean pass: users' epochs, then
 * single sessions. Writing either twice changes nothing; missing one leaves a revoked token accepted
 * elsewhere.
 */
@Injectable()
export class SessionEpochReconciler {
  // Start of the last pass that published everything it read.
  private watermark: Date | null = null;
  private readonly accessTtlMs: number;
  private readonly firstPassLookbackMs: number;

  constructor(
    @Inject(SESSION_EPOCH_CHANGES) private readonly sessionEpochChanges: SessionEpochChangesPort,
    @Inject(SESSION_EPOCH_PUBLISHER) private readonly sessionEpochPublisher: SessionEpochPublisherPort,
    @Inject(REVOKED_SESSIONS) private readonly revokedSessions: RevokedSessionsPort,
    @Inject(TOKEN_DENYLIST) private readonly tokenDenylist: TokenDenylistPort,
    private readonly logger: PinoLogger,
    config: ConfigService,
  ) {
    logger.setContext(LOG_CONTEXT);
    this.accessTtlMs = durationToMs(config.getOrThrow<string>('auth.jwtAccessTtl'));
    this.firstPassLookbackMs = Math.max(MIN_FIRST_PASS_LOOKBACK_MS, this.accessTtlMs);
  }

  async reconcileOnce(now = new Date()): Promise<void> {
    const from = this.watermark?.getTime() ?? now.getTime() - this.firstPassLookbackMs;
    const since = new Date(from - OVERLAP_MS);

    // Left where it is after a failure, so the next pass starts over from the same point.
    if ((await this.publishEpochs(since)) && (await this.denylistSessions(since))) this.watermark = now;
  }

  private publishEpochs(since: Date): Promise<boolean> {
    return this.republish<EpochChange>(
      (after) => this.sessionEpochChanges.listChanges(since, after, PAGE_SIZE),
      ({ userId, epoch }) => this.sessionEpochPublisher.publish(userId, epoch),
      ({ userId }) => ({ userId }),
    );
  }

  private denylistSessions(since: Date): Promise<boolean> {
    return this.republish<RevokedSession>(
      (after) => this.revokedSessions.listRevoked(since, after, PAGE_SIZE),
      ({ sessionId, revokedAt }) =>
        this.tokenDenylist.denylistSession(sessionId, sessionDenylistExpiry(revokedAt, this.accessTtlMs)),
      ({ sessionId }) => ({ sessionId }),
    );
  }

  /** False when a write failed: Redis is down for the rest of the rows too. */
  private async republish<T>(
    page: (after: T | null) => Promise<T[]>,
    write: (row: T) => Promise<unknown>,
    idsOf: (row: T) => Record<string, string>,
  ): Promise<boolean> {
    let after: T | null = null;
    for (;;) {
      const rows = await page(after);
      for (const row of rows) {
        try {
          await write(row);
        } catch (error) {
          this.logger.warn({ ...idsOf(row), err: toError(error) }, 'session epoch reconcile pass aborted');
          return false;
        }
      }
      if (rows.length < PAGE_SIZE) return true;
      after = rows[rows.length - 1];
    }
  }
}
