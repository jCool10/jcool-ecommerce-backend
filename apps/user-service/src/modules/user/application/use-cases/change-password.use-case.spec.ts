import { UnauthorizedException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { User } from '../../domain/entities/user.entity';
import { FakeLoginBackoff } from '../../testing/login-backoff.double';
import { PlainPasswordHasher } from '../../testing/plain-password-hasher.double';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeSessionEpochPublisher } from '../../testing/session-epoch.double';
import { RecordingTokenDenylist } from '../../testing/token-denylist.double';
import { FakeUserRepository } from '../../testing/user-repository.double';
import { SessionService } from '../services';
import { type ChangePasswordInput, ChangePasswordUseCase } from './change-password.use-case';

const IP = '203.0.113.7';

describe('ChangePasswordUseCase', () => {
  let log: string[];
  let users: FakeUserRepository;
  let refreshTokens: FakeRefreshTokenRepository;
  let backoff: FakeLoginBackoff;
  let useCase: ChangePasswordUseCase;

  beforeEach(() => {
    log = [];
    backoff = new FakeLoginBackoff();
    users = new FakeUserRepository();
    users.user = User.create({
      id: 'u1',
      email: 'user@test.local',
      passwordHash: 'hashed:old-pw',
      role: 'CUSTOMER',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    refreshTokens = new FakeRefreshTokenRepository(log);
    useCase = new ChangePasswordUseCase(
      users,
      new PlainPasswordHasher(),
      new SessionService(
        refreshTokens,
        new FakeSessionEpochPublisher(log),
        new RecordingTokenDenylist(log),
        fakeConfigService({ 'auth.jwtAccessTtl': '5m' }),
      ),
      backoff,
    );
  });

  const change = (input: Partial<ChangePasswordInput> = {}): Promise<void> =>
    useCase.execute({ userId: 'u1', currentPassword: 'old-pw', newPassword: 'new-password', ip: IP, ...input });

  it('trusts only the network it was changed from once the password is replaced', async () => {
    await change();

    expect(backoff.calls).toEqual([['passwordReplaced', { email: 'user@test.local', ip: IP }]]);
  });

  it('stores the new hash in the write that revokes every session, then publishes the epoch', async () => {
    await change();

    expect(refreshTokens.revokedAll).toEqual([
      { userId: 'u1', newPasswordHash: 'hashed:new-password', verifiedPasswordHash: 'hashed:old-pw' },
    ]);
    expect(log).toEqual(['revokeAllForUser', 'publish']);
  });

  // A reset may have replaced the hash the current password was checked against.
  it('answers 401 and publishes nothing when the hash it verified is no longer stored', async () => {
    refreshTokens.revokeAllEpoch = null;

    await expect(change()).rejects.toBeInstanceOf(UnauthorizedException);

    expect(log).toEqual(['revokeAllForUser']);
    expect(backoff.calls).toEqual([]);
  });

  // Otherwise anyone holding a stolen access token could sign every other session out.
  it('rejects a wrong current password with 401 and changes nothing', async () => {
    await expect(change({ currentPassword: 'wrong-pw' })).rejects.toBeInstanceOf(UnauthorizedException);

    expect(log).toEqual([]);
    expect(backoff.calls).toEqual([]);
  });

  it('rejects with 401 when the user no longer exists', async () => {
    users.user = null;

    await expect(change({ userId: 'gone' })).rejects.toBeInstanceOf(UnauthorizedException);

    expect(log).toEqual([]);
  });
});
