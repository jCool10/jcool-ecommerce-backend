import { UnauthorizedException } from '@nestjs/common';
import type { Mock } from 'vitest';
import { EPOCH_MS, encode } from '@jcool/id-codec';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import { hashRefreshToken } from '..';
import { EchoAccessTokenSigner, claimsOf } from '../../testing/access-token-signer.double';
import { RecordingAuthAudit } from '../../testing/recording-auth-audit.double';
import { FakeRefreshTokenRepository } from '../../testing/refresh-token-repository.double';
import { FakeSessionEpochPublisher } from '../../testing/session-epoch.double';
import { type IdGeneratorPort, type RotateOutcome, SessionEpochNotPublishedError } from '../ports';
import { AuthTokensService, IdGeneratorService } from '../services';
import { RefreshTokensUseCase } from './refresh-tokens.use-case';

const OWNER = encode({ tsMs: EPOCH_MS + 1, nodeId: 1, sequence: 0 });
const PRESENTED = 'presented-raw-refresh-token';

describe('RefreshTokensUseCase', () => {
  let log: string[];
  let refreshTokens: FakeRefreshTokenRepository;
  let signer: EchoAccessTokenSigner;
  let audit: RecordingAuthAudit;
  let publisher: FakeSessionEpochPublisher;
  let warn: Mock;
  let useCase: RefreshTokensUseCase;

  const refused = (): Promise<unknown> =>
    useCase.execute(PRESENTED).then(
      () => 'rotated',
      (error: unknown) => error,
    );

  beforeEach(() => {
    log = [];
    const ids: IdGeneratorPort = {
      mint: () => {
        log.push('mint');
        return Promise.resolve(['successor']);
      },
    };
    refreshTokens = new FakeRefreshTokenRepository(log);
    refreshTokens.owner = { userId: OWNER, familyId: 'fam1', rotatable: true };
    signer = new EchoAccessTokenSigner();
    audit = new RecordingAuthAudit();
    publisher = new FakeSessionEpochPublisher(log);
    warn = vi.fn();
    const idGeneratorService = new IdGeneratorService(ids);
    useCase = new RefreshTokensUseCase(
      refreshTokens,
      idGeneratorService,
      new AuthTokensService(
        signer,
        fakeConfigService({ 'auth.refreshTokenTtl': '7d' }),
        refreshTokens,
        idGeneratorService,
      ),
      audit,
      publisher,
      fakeConfigService({ 'auth.refreshReuseGrace': '20s' }),
      fakePinoLogger({ warn }),
    );
  });

  it('rotates a valid token into a new pair carrying the epoch read under the lock', async () => {
    refreshTokens.outcome = { status: 'rotated', userId: OWNER, role: 'CUSTOMER', tokenEpoch: 3 };

    const result = await useCase.execute(PRESENTED);

    expect(refreshTokens.rotations).toEqual([
      {
        presentedTokenHash: hashRefreshToken(PRESENTED),
        expectedUserId: OWNER,
        successorId: 'successor',
        newTokenHash: hashRefreshToken(result.refreshToken),
        newExpiresAt: expect.any(Date) as Date,
        reuseGraceMs: 20_000,
      },
    ]);
    expect(claimsOf(result.accessToken)).toMatchObject({ sub: OWNER, role: 'CUSTOMER', sid: 'fam1', epoch: 3 });
    expect(result).toMatchObject({ userId: OWNER, expiresIn: signer.expiresIn });
  });

  it("mints the successor's id before the row lock is taken", async () => {
    refreshTokens.outcome = { status: 'rotated', userId: OWNER, role: 'CUSTOMER', tokenEpoch: 0 };

    await useCase.execute(PRESENTED);

    expect(log).toEqual(['findOwner', 'mint', 'rotate']);
  });

  it('answers an unknown token with 401 without minting or locking anything', async () => {
    refreshTokens.owner = null;

    expect(await refused()).toBeInstanceOf(UnauthorizedException);
    expect(log).toEqual(['findOwner']);
  });

  it('treats a replayed superseded token as theft and publishes the epoch the revoke bumped', async () => {
    refreshTokens.owner = { userId: OWNER, familyId: 'fam1', rotatable: false };
    refreshTokens.outcome = { status: 'reuse', userId: OWNER, familyId: 'fam1', tokenEpoch: 4 };

    expect(await refused()).toBeInstanceOf(UnauthorizedException);

    // A retired token never waits on the id service.
    expect(log).toEqual(['findOwner', 'rotate', 'publish']);
    expect(refreshTokens.rotations[0].successorId).toBeNull();
    expect(audit.records).toEqual([
      {
        event: 'token.reuse_detected',
        outcome: 'failure',
        userId: OWNER,
        reason: 'refresh_token_reuse',
        metadata: { familyId: 'fam1' },
      },
    ]);
    // Revoking refresh rows is not enough; the epoch kills the access token the thief already holds.
    expect(publisher.published.get(OWNER)).toBe(4);
    // The alert must carry the user and family as fields to be actionable.
    expect(warn).toHaveBeenCalledExactlyOnceWith({ userId: OWNER, familyId: 'fam1' }, expect.any(String));
    expect(signer.signed).toHaveLength(0);
  });

  it('records and logs a theft before raising a failed publish', async () => {
    refreshTokens.owner = { userId: OWNER, familyId: 'fam1', rotatable: false };
    refreshTokens.outcome = { status: 'reuse', userId: OWNER, familyId: 'fam1', tokenEpoch: 4 };
    publisher.failFor.add(OWNER);

    expect(await refused()).toBeInstanceOf(SessionEpochNotPublishedError);

    expect(audit.records).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('ends a replay of a merely revoked token with 401 and no theft response', async () => {
    refreshTokens.owner = { userId: OWNER, familyId: 'fam1', rotatable: false };
    refreshTokens.outcome = { status: 'reuse', userId: OWNER, familyId: 'fam1', tokenEpoch: null };

    expect(await refused()).toBeInstanceOf(UnauthorizedException);

    expect(publisher.published.has(OWNER)).toBe(false);
    expect(audit.records).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses a token replayed within the grace window without publishing or alerting', async () => {
    refreshTokens.owner = { userId: OWNER, familyId: 'fam1', rotatable: false };
    refreshTokens.outcome = { status: 'replayed' };

    expect(await refused()).toBeInstanceOf(UnauthorizedException);

    expect(publisher.published.has(OWNER)).toBe(false);
    expect(audit.records).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
    expect(signer.signed).toHaveLength(0);
    expect(refreshTokens.rotations[0].successorId).toBeNull();
  });

  it('refuses every unusable token with the same 401 message', async () => {
    const reuse = { status: 'reuse', userId: OWNER, familyId: 'fam1' } as const;
    const outcomes: RotateOutcome[] = [
      { status: 'invalid' },
      { status: 'replayed' },
      { ...reuse, tokenEpoch: 4 },
      { ...reuse, tokenEpoch: null },
    ];

    const refusals: unknown[] = [];
    for (const outcome of outcomes) {
      refreshTokens.outcome = outcome;
      refusals.push(await refused());
    }
    refreshTokens.owner = null;
    refusals.push(await refused());

    for (const refusal of refusals) expect(refusal).toBeInstanceOf(UnauthorizedException);
    expect(new Set(refusals.map((refusal) => (refusal as Error).message)).size).toBe(1);
    expect(signer.signed).toHaveLength(0);
  });
});
