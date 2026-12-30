import { ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Email } from '../../domain';
import type { User } from '../../domain/entities/user.entity';
import {
  LOGIN_BACKOFF,
  type LoginBackoffPort,
  LoginTemporarilyBlockedError,
  PASSWORD_HASHER,
  type PasswordHasherPort,
  USER_REPOSITORY,
  type UserRepositoryPort,
} from '../ports';
import { type AuthTokens, AuthTokensService } from '../services';

export interface LoginUserInput {
  email: string;
  password: string;
  ip: string;
}

// Identical 401 for "no such email" and "wrong password" — never reveal which.
const INVALID_CREDENTIALS = 'Invalid credentials';

// Throwaway password whose hash is verified on the unknown-email path so timing
// doesn't distinguish "no user" from "wrong password". Not a secret.
const DUMMY_PASSWORD = 'dummy-password-for-constant-time-login';

@Injectable()
export class LoginUserUseCase {
  private dummyHashPromise?: Promise<string>;
  private readonly requireVerifiedEmail: boolean;

  constructor(
    @Inject(USER_REPOSITORY) private readonly userRepo: UserRepositoryPort,
    @Inject(PASSWORD_HASHER) private readonly passwordHasher: PasswordHasherPort,
    private readonly authTokensService: AuthTokensService,
    @Inject(LOGIN_BACKOFF) private readonly loginBackoff: LoginBackoffPort,
    config: ConfigService,
  ) {
    this.requireVerifiedEmail = config.get<boolean>('auth.requireVerifiedEmail') ?? false;
  }

  async execute(input: LoginUserInput): Promise<AuthTokens> {
    const email = Email.of(input.email).value;
    const attempt = { email, ip: input.ip };

    const admission = await this.loginBackoff.admit(attempt);
    if (!admission.allowed) throw new LoginTemporarilyBlockedError(admission.retryAfterSec);

    let user: User | null;
    try {
      user = await this.findByCredentials(email, input.password);
    } catch (error) {
      if (admission.counted) await this.loginBackoff.refund(email);
      throw error;
    }
    if (!user) throw new UnauthorizedException(INVALID_CREDENTIALS);

    if (this.requireVerifiedEmail && !user.isEmailVerified) {
      await this.loginBackoff.succeeded(attempt);
      throw new ForbiddenException('Email not verified');
    }

    // A password change committed after the verify: answered like a wrong password, and trusted as little.
    const tokens = await this.authTokensService.issuePair(user);
    if (!tokens) throw new UnauthorizedException(INVALID_CREDENTIALS);
    await this.loginBackoff.succeeded(attempt);
    return tokens;
  }

  private async findByCredentials(email: string, password: string): Promise<User | null> {
    const user = await this.userRepo.findByEmail(email);
    // An unknown email burns an equivalent verify.
    const matches = await this.passwordHasher.verify(user?.passwordHash ?? (await this.getDummyHash()), password);
    return matches ? user : null;
  }

  private getDummyHash(): Promise<string> {
    // Clear the field on a rejected hash() so the next login retries: caching a rejection would 500
    // every unknown-email login and re-open the oracle.
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = this.passwordHasher.hash(DUMMY_PASSWORD).catch((error: unknown) => {
        this.dummyHashPromise = undefined;
        throw error;
      });
    }
    return this.dummyHashPromise;
  }
}
