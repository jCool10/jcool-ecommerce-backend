import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { encode } from '@jcool/id-codec';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { User } from '../../domain/entities/user.entity';
import { EchoAccessTokenSigner, claimsOf } from '../../testing/access-token-signer.double';
import { RecordingIdGenerator } from '../../testing/id-generator.double';
import { FakeLoginBackoff } from '../../testing/login-backoff.double';
import { PlainPasswordHasher } from '../../testing/plain-password-hasher.double';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeUserRepository } from '../../testing/user-repository.double';
import { LoginTemporarilyBlockedError, PasswordHasherBusyError } from '../ports';
import { type AuthTokens, AuthTokensService, IdGeneratorService } from '../services';
import { LoginUserUseCase } from './login-user.use-case';

const USER_ID = encode({ tsMs: Date.UTC(2026, 8, 1), nodeId: 1, sequence: 0 });
const EMAIL = 'user@example.com';
const IP = '203.0.113.7';
const ATTEMPT = { email: EMAIL, ip: IP };

function makeUser(emailVerifiedAt: Date | null = null): User {
  return new User(USER_ID, EMAIL, 'hashed:correct-password', 'CUSTOMER', new Date(), new Date(), emailVerifiedAt);
}

describe('LoginUserUseCase', () => {
  let users: FakeUserRepository;
  let hasher: PlainPasswordHasher;
  let refreshTokens: FakeRefreshTokenRepository;
  let backoff: FakeLoginBackoff;

  const loginUseCase = (requireVerifiedEmail = false): LoginUserUseCase =>
    new LoginUserUseCase(
      users,
      hasher,
      new AuthTokensService(
        new EchoAccessTokenSigner(),
        fakeConfigService({ 'auth.refreshTokenTtl': '7d' }),
        refreshTokens,
        new IdGeneratorService(new RecordingIdGenerator()),
      ),
      backoff,
      fakeConfigService({ 'auth.requireVerifiedEmail': requireVerifiedEmail }),
    );
  const login = (password: string, email = EMAIL, useCase = loginUseCase()): Promise<AuthTokens> =>
    useCase.execute({ email, password, ip: IP });
  const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => 'resolved',
      (error: unknown) => error,
    );

  beforeEach(() => {
    users = new FakeUserRepository();
    hasher = new PlainPasswordHasher();
    refreshTokens = new FakeRefreshTokenRepository();
    backoff = new FakeLoginBackoff();
  });

  it('issues a token pair for valid credentials under the normalized address', async () => {
    users.user = makeUser();

    const tokens = await login('correct-password', '  User@Example.COM ');

    expect(users.lastFindEmail).toBe(EMAIL);
    expect(claimsOf(tokens.accessToken).sub).toBe(USER_ID);
    expect(refreshTokens.created.map((token) => token.userId)).toEqual([USER_ID]);
  });

  it('throws 401 on a wrong password and issues no tokens', async () => {
    users.user = makeUser();

    await expect(login('wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(refreshTokens.created).toHaveLength(0);
  });

  // Timing parity: an unknown address must cost the same argon2 verify as a wrong password.
  it('runs a password verify for an unknown email before its 401', async () => {
    await expect(login('whatever', 'nobody@example.com')).rejects.toBeInstanceOf(UnauthorizedException);

    expect({ hashCalls: hasher.hashCalls, verifyCalls: hasher.verifyCalls }).toEqual({ hashCalls: 1, verifyCalls: 1 });
    expect(refreshTokens.created).toHaveLength(0);
  });

  it('answers a wrong password and an unknown email with the same 401 message', async () => {
    users.user = makeUser();
    const wrongPassword = await failureOf(login('wrong'));
    users.user = null;
    const unknownEmail = await failureOf(login('wrong', 'nobody@example.com'));

    expect(wrongPassword).toBeInstanceOf(UnauthorizedException);
    expect(unknownEmail).toBeInstanceOf(UnauthorizedException);
    expect((wrongPassword as Error).message).toBe((unknownEmail as Error).message);
  });

  it('answers 401 when the credential it verified was replaced before its session was stored', async () => {
    users.user = makeUser();
    const wrongPassword = await failureOf(login('wrong'));
    refreshTokens.createOutcome = { status: 'credentials_changed' };

    const replaced = await failureOf(login('correct-password'));

    expect(replaced).toBeInstanceOf(UnauthorizedException);
    expect((replaced as Error).message).toBe((wrongPassword as Error).message);
  });

  describe('with the verified-email gate on', () => {
    it('refuses an unverified account with 403 and issues no tokens', async () => {
      users.user = makeUser(null);

      await expect(login('correct-password', EMAIL, loginUseCase(true))).rejects.toBeInstanceOf(ForbiddenException);
      expect(refreshTokens.created).toHaveLength(0);
    });

    // The gate applies only after the credentials pass, so a bad password never reveals the account.
    it('still answers a wrong password with the generic 401', async () => {
      users.user = makeUser(null);

      await expect(login('wrong', EMAIL, loginUseCase(true))).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('login backoff', () => {
    it('checks no password while the account is blocked, right or wrong', async () => {
      users.user = makeUser();
      backoff.admission = { allowed: false, retryAfterSec: 30 };

      const refusal = await failureOf(login('correct-password'));

      expect(refusal).toBeInstanceOf(LoginTemporarilyBlockedError);
      expect((refusal as LoginTemporarilyBlockedError).retryAfterSec).toBe(30);
      expect(users.lastFindEmail).toBeUndefined();
      expect(hasher.verifyCalls).toBe(0);
    });

    it('leaves a wrong password counted and clears the count on a right one', async () => {
      users.user = makeUser();

      await failureOf(login('wrong'));
      expect(backoff.calls).toEqual([['admit', ATTEMPT]]);

      await login('correct-password');
      expect(backoff.calls.slice(1)).toEqual([
        ['admit', ATTEMPT],
        ['succeeded', ATTEMPT],
      ]);
    });

    it('trusts no network that logged in with a password replaced meanwhile', async () => {
      users.user = makeUser();
      refreshTokens.createOutcome = { status: 'credentials_changed' };

      await failureOf(login('correct-password'));

      expect(backoff.calls).toEqual([['admit', ATTEMPT]]);
    });

    it('clears the count for the right password of an unverified account', async () => {
      users.user = makeUser(null);

      await failureOf(login('correct-password', EMAIL, loginUseCase(true)));

      expect(backoff.calls).toEqual([
        ['admit', ATTEMPT],
        ['succeeded', ATTEMPT],
      ]);
    });

    it('gives back an attempt whose password was never checked, if it was counted at all', async () => {
      users.user = makeUser();
      hasher.busy = true;

      expect(await failureOf(login('correct-password'))).toBeInstanceOf(PasswordHasherBusyError);
      expect(backoff.calls).toEqual([
        ['admit', ATTEMPT],
        ['refund', EMAIL],
      ]);

      backoff.admission = { allowed: true, counted: false };
      await failureOf(login('correct-password'));
      expect(backoff.calls.slice(2)).toEqual([['admit', ATTEMPT]]);
    });
  });
});
