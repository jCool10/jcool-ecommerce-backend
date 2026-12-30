import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v7 as uuidv7 } from 'uuid';
import type { User } from '../../domain/entities/user.entity';
import type { Role } from '@jcool/platform/rbac';
import { durationToMs, hashRefreshToken } from '..';
import {
  ACCESS_TOKEN_SIGNER,
  type AccessTokenSignerPort,
  REFRESH_TOKEN_REPOSITORY,
  type RefreshTokenRepositoryPort,
} from '../ports';
import { IdGeneratorService } from './id-generator.service';

export interface AuthTokens {
  /** Signed JWT (ES256). */
  accessToken: string;
  /** Opaque high-entropy string; only the SHA-256 hash is persisted. */
  refreshToken: string;
  /** Seconds — a client hint for proactive refresh. */
  expiresIn: number;
}

export interface AccessTokenSubject {
  userId: string;
  role: Role;
  epoch?: number;
  /** The refresh-token family; revoking it revokes the token. */
  sessionId?: string;
}

export interface IssuedRefreshToken {
  /** Returned to the client once, never stored. */
  raw: string;
  /** SHA-256 hex of `raw` — this is what gets persisted and looked up. */
  hash: string;
  expiresAt: Date;
}

@Injectable()
export class AuthTokensService {
  private readonly refreshTtlMs: number;

  constructor(
    @Inject(ACCESS_TOKEN_SIGNER) private readonly accessTokenSigner: AccessTokenSignerPort,
    config: ConfigService,
    @Inject(REFRESH_TOKEN_REPOSITORY)
    private readonly refreshTokenRepo: RefreshTokenRepositoryPort,
    private readonly idGeneratorService: IdGeneratorService,
  ) {
    this.refreshTtlMs = durationToMs(config.getOrThrow<string>('auth.refreshTokenTtl'));
  }

  get accessExpiresIn(): number {
    return this.accessTokenSigner.expiresIn;
  }

  // Fresh jti per token, so logout can denylist exactly this one.
  signAccess({ userId, role, epoch = 0, sessionId }: AccessTokenSubject): Promise<string> {
    return this.accessTokenSigner.sign({ sub: userId, role, jti: uuidv7(), sid: sessionId, epoch });
  }

  // Mints only: the caller owns the family id and the persistence.
  newRefreshToken(): IssuedRefreshToken {
    const raw = randomBytes(48).toString('base64url');
    return { raw, hash: hashRefreshToken(raw), expiresAt: new Date(Date.now() + this.refreshTtlMs) };
  }

  /** Null when the password `user` was verified against has been replaced since it was read. */
  async issuePair(user: User): Promise<AuthTokens | null> {
    // Login opens a fresh token family (= one session/device).
    const refresh = this.newRefreshToken();
    const sessionId = await this.idGeneratorService.mintId();
    const stored = await this.refreshTokenRepo.create({
      userId: user.id,
      tokenHash: refresh.hash,
      familyId: sessionId,
      expiresAt: refresh.expiresAt,
      verifiedPasswordHash: user.passwordHash,
    });
    if (stored.status === 'credentials_changed') return null;

    return {
      accessToken: await this.signAccess({
        userId: user.id,
        role: stored.role,
        epoch: stored.tokenEpoch,
        sessionId,
      }),
      refreshToken: refresh.raw,
      expiresIn: this.accessTokenSigner.expiresIn,
    };
  }
}
