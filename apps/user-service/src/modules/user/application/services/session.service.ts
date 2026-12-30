import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { durationToMs, hashRefreshToken } from '..';
import {
  REFRESH_TOKEN_REPOSITORY,
  type ActiveSession,
  type PasswordReplacement,
  publishEpochOrRaise,
  type RedeemPasswordResetInput,
  type RefreshTokenRepositoryPort,
  SESSION_EPOCH_PUBLISHER,
  type SessionEpochPublisherPort,
  TOKEN_DENYLIST,
  type TokenDenylistPort,
} from '../ports';
import { sessionDenylistExpiry } from '../session-denylist-expiry';

@Injectable()
export class SessionService {
  private readonly accessTtlMs: number;

  constructor(
    @Inject(REFRESH_TOKEN_REPOSITORY) private readonly refreshTokenRepo: RefreshTokenRepositoryPort,
    @Inject(SESSION_EPOCH_PUBLISHER) private readonly sessionEpochPublisher: SessionEpochPublisherPort,
    @Inject(TOKEN_DENYLIST) private readonly tokenDenylist: TokenDenylistPort,
    config: ConfigService,
  ) {
    this.accessTtlMs = durationToMs(config.getOrThrow<string>('auth.jwtAccessTtl'));
  }

  listActiveSessions(userId: string, currentRawToken: string | null): Promise<ActiveSession[]> {
    const currentHash = currentRawToken ? hashRefreshToken(currentRawToken) : null;
    return this.refreshTokenRepo.listActiveSessions(userId, currentHash);
  }

  /**
   * Ends the session's refresh token, then every access token it was issued. False if the session isn't
   * theirs. The revoke is committed by the time Redis is written, so a failure there is a 5xx the
   * reconciler later repairs, as for an epoch.
   */
  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    if (!(await this.refreshTokenRepo.revokeFamily(userId, sessionId))) return false;
    await this.tokenDenylist.denylistSession(sessionId, sessionDenylistExpiry(new Date(), this.accessTtlMs));
    return true;
  }

  // The epoch bump is what rejects already-issued access tokens; revoking the refresh rows alone
  // would only stop the next refresh.
  async revokeAll(userId: string): Promise<void> {
    const epoch = await this.refreshTokenRepo.revokeAllForUser(userId);
    await this.publish(userId, epoch);
  }

  /**
   * The new hash, the epoch bump and the revoke commit together, so no session outlives the old
   * password. False when nothing was written (see {@link RefreshTokenRepositoryPort.revokeAllForUser}).
   */
  async replacePassword(userId: string, replacement: PasswordReplacement): Promise<boolean> {
    const epoch = await this.refreshTokenRepo.revokeAllForUser(userId, replacement);
    await this.publish(userId, epoch);
    return epoch !== null;
  }

  /** As {@link replacePassword}, authorised by a reset token spent in the same commit; false when it is not live. */
  async redeemPasswordReset(input: RedeemPasswordResetInput): Promise<boolean> {
    const epoch = await this.refreshTokenRepo.redeemPasswordReset(input);
    await this.publish(input.userId, epoch);
    return epoch !== null;
  }

  private async publish(userId: string, epoch: number | null): Promise<void> {
    if (epoch !== null) await publishEpochOrRaise(this.sessionEpochPublisher, userId, epoch);
  }
}
