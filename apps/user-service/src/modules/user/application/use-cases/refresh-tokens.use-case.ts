import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { durationToMs, hashRefreshToken } from '..';
import {
  AUTH_AUDIT,
  type AuthAuditPort,
  publishEpochOrRaise,
  REFRESH_TOKEN_REPOSITORY,
  type RefreshTokenRepositoryPort,
  SESSION_EPOCH_PUBLISHER,
  type SessionEpochPublisherPort,
} from '../ports';
import { type AuthTokens, AuthTokensService, IdGeneratorService } from '../services';

// One generic message for every failure branch so a caller can't probe validity.
const INVALID_REFRESH_TOKEN = 'Invalid refresh token';

const LOG_CONTEXT = 'RefreshTokens';

@Injectable()
export class RefreshTokensUseCase {
  private readonly reuseGraceMs: number;

  constructor(
    @Inject(REFRESH_TOKEN_REPOSITORY) private readonly refreshTokenRepo: RefreshTokenRepositoryPort,
    private readonly idGeneratorService: IdGeneratorService,
    private readonly authTokensService: AuthTokensService,
    @Inject(AUTH_AUDIT) private readonly authAudit: AuthAuditPort,
    @Inject(SESSION_EPOCH_PUBLISHER) private readonly sessionEpochPublisher: SessionEpochPublisherPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
    this.reuseGraceMs = durationToMs(config.getOrThrow<string>('auth.refreshReuseGrace'));
  }

  // Cookie-authenticated, so no request.user carries the userId the caller's audit line needs.
  async execute(rawRefreshToken: string): Promise<AuthTokens & { userId: string }> {
    const presentedTokenHash = hashRefreshToken(rawRefreshToken);
    const owner = await this.refreshTokenRepo.findOwner(presentedTokenHash);
    if (!owner) {
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    // A retired token skips the mint, so theft detection never waits on the id service. An id
    // minted for a rotation that then loses the race is never used, which costs nothing.
    const successorId = owner.rotatable ? await this.idGeneratorService.mintId() : null;
    const successor = this.authTokensService.newRefreshToken();
    const outcome = await this.refreshTokenRepo.rotate({
      presentedTokenHash,
      expectedUserId: owner.userId,
      successorId,
      newTokenHash: successor.hash,
      newExpiresAt: successor.expiresAt,
      reuseGraceMs: this.reuseGraceMs,
    });

    if (outcome.status === 'replayed') {
      // A second tab or a retried request, not evidence of theft: nothing is revoked, bumped or alerted.
      this.logger.debug({ userId: owner.userId, familyId: owner.familyId }, 'refresh token replayed within grace');
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    if (outcome.status === 'reuse') {
      // Family already revoked in the transaction; the client gets the same generic 401.
      const session = { userId: outcome.userId, familyId: outcome.familyId };
      if (outcome.tokenEpoch !== null) {
        // A superseded token replayed is the classic stolen-token signature.
        this.authAudit.record({
          event: 'token.reuse_detected',
          outcome: 'failure',
          userId: outcome.userId,
          reason: 'refresh_token_reuse',
          metadata: { familyId: outcome.familyId },
        });
        this.logger.warn(session, 'refresh token reuse detected — session revoked');
        // Last, so a failed publish cannot cost the audit record or the alert above.
        await publishEpochOrRaise(this.sessionEpochPublisher, outcome.userId, outcome.tokenEpoch);
      } else {
        // A merely-revoked token replayed (post-logout) is benign — diagnostic only.
        this.logger.debug(session, 'revoked refresh token replayed — session already ended');
      }
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    if (outcome.status === 'invalid') {
      throw new UnauthorizedException(INVALID_REFRESH_TOKEN);
    }

    const accessToken = await this.authTokensService.signAccess({
      userId: outcome.userId,
      role: outcome.role,
      epoch: outcome.tokenEpoch,
      sessionId: owner.familyId,
    });
    return {
      accessToken,
      refreshToken: successor.raw,
      expiresIn: this.authTokensService.accessExpiresIn,
      userId: outcome.userId,
    };
  }
}
