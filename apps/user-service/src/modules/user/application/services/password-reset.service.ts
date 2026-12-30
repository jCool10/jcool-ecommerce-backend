import { randomBytes } from 'node:crypto';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { durationToMs, sha256Hex } from '..';
import {
  AUTH_AUDIT,
  type AuthAuditPort,
  LOGIN_BACKOFF,
  type LoginBackoffPort,
  MAILER,
  type MailerPort,
  PASSWORD_HASHER,
  type PasswordHasherPort,
  PASSWORD_RESET_TOKEN_REPOSITORY,
  type PasswordResetTokenRepositoryPort,
  USER_REPOSITORY,
  type UserRepositoryPort,
} from '../ports';
import { SessionService } from './session.service';

const INVALID_RESET_TOKEN = 'Invalid or expired password-reset token';

export interface ResetRecipient {
  id: string;
  email: string;
}

@Injectable()
export class PasswordResetService {
  private readonly ttlMs: number;

  constructor(
    @Inject(PASSWORD_RESET_TOKEN_REPOSITORY)
    private readonly passwordResetTokenRepo: PasswordResetTokenRepositoryPort,
    @Inject(PASSWORD_HASHER) private readonly passwordHasher: PasswordHasherPort,
    private readonly sessionService: SessionService,
    @Inject(MAILER) private readonly mailer: MailerPort,
    @Inject(AUTH_AUDIT) private readonly authAudit: AuthAuditPort,
    @Inject(USER_REPOSITORY) private readonly userRepo: UserRepositoryPort,
    @Inject(LOGIN_BACKOFF) private readonly loginBackoff: LoginBackoffPort,
    config: ConfigService,
  ) {
    this.ttlMs = durationToMs(config.getOrThrow<string>('auth.passwordResetTtl'));
  }

  async issueAndSend(recipient: ResetRecipient): Promise<void> {
    const rawToken = randomBytes(32).toString('base64url');

    const issued = await this.passwordResetTokenRepo.issue({
      userId: recipient.id,
      tokenHash: sha256Hex(rawToken),
      expiresAt: new Date(Date.now() + this.ttlMs),
    });
    if (!issued) return;

    // Not awaited, for the reason spelled out in EmailVerificationService: forgot-password answers 202
    // for any address, and a mail server's latency on the existing-account branch alone would hand back
    // that difference. The catch is only what `void` needs.
    void this.mailer.sendPasswordReset({ to: recipient.email, token: rawToken }).catch(() => undefined);

    this.authAudit.record({
      event: 'password.reset_requested',
      outcome: 'success',
      userId: recipient.id,
      email: recipient.email,
    });
  }

  /** One generic 400 covers invalid, expired, cancelled and already-used tokens alike. */
  async reset(rawToken: string, newPassword: string, ip: string): Promise<{ userId: string }> {
    const tokenHash = sha256Hex(rawToken);
    // Looked up first so a bad token never costs a password hash, which is slow by design.
    const userId = await this.passwordResetTokenRepo.findRedeemable(tokenHash);
    const user = userId === null ? null : await this.userRepo.findById(userId);
    if (userId === null || user === null) throw new BadRequestException(INVALID_RESET_TOKEN);

    const newPasswordHash = await this.passwordHasher.hash(newPassword);
    // A reset is a compromise response, so every session goes, including one a login holding the old
    // password is storing right now.
    const redeemed = await this.sessionService.redeemPasswordReset({ tokenHash, userId, newPasswordHash });
    if (!redeemed) throw new BadRequestException(INVALID_RESET_TOKEN);

    // Trusting this network is what lets the owner in while someone keeps guessing the account.
    await this.loginBackoff.passwordReplaced({ email: user.email, ip });
    return { userId };
  }
}
