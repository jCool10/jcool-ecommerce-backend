import { describe, expect, it, vi } from 'vitest';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { CheckoutIntakeRepositoryPort } from '../ports/checkout-intake-repository.port';
import { CheckoutIntakeNotReadyError, type ProcessCheckoutIntakeUseCase } from './process-checkout-intake.use-case';
import { LAPSED_BATCH_SIZE, RecoverCheckoutIntakesUseCase } from './recover-checkout-intakes.use-case';

describe('RecoverCheckoutIntakesUseCase', () => {
  it.each([
    { name: 'as many as are stranded', stranded: 3, lapsed: 0, hands: 3 },
    { name: 'no more than it has hands', stranded: 400, lapsed: 0, hands: LAPSED_BATCH_SIZE },
    { name: 'with the hands the abandoned leave free', stranded: 400, lapsed: 4, hands: LAPSED_BATCH_SIZE - 4 },
    { name: 'none beside a queue that moves', stranded: 0, lapsed: 0, hands: 0 },
  ])('takes $name', async ({ stranded, lapsed, hands }) => {
    const takeNext = vi.fn().mockResolvedValue(true);
    const recover = new RecoverCheckoutIntakesUseCase(
      {
        findOverdue: vi.fn().mockResolvedValue([]),
        findLapsed: vi.fn().mockResolvedValue(Array.from({ length: lapsed }, (_, i) => `lapsed-${i}`)),
        countQueuedBefore: vi.fn().mockResolvedValue(stranded),
      } as unknown as CheckoutIntakeRepositoryPort,
      { resume: vi.fn().mockResolvedValue(undefined), takeNext } as unknown as ProcessCheckoutIntakeUseCase,
      fakePinoLogger(),
    );

    await expect(recover.execute()).resolves.toEqual({ expired: 0, resumed: lapsed, taken: hands, failed: 0 });

    expect(takeNext).toHaveBeenCalledTimes(hands);
  });

  it('expires the overdue and carries on with the abandoned, one failure stopping none of the others', async () => {
    const expire = vi.fn((intake: { id: string }) =>
      intake.id === 'late-1' ? Promise.reject(new Error('deadlock')) : Promise.resolve(),
    );
    const resume = vi.fn((id: string) =>
      id === 'lapsed-1' ? Promise.reject(new CheckoutIntakeNotReadyError(id, 'engine down')) : Promise.resolve(),
    );
    const warn = vi.fn();
    const error = vi.fn();
    const recover = new RecoverCheckoutIntakesUseCase(
      {
        findOverdue: vi.fn().mockResolvedValue([{ id: 'late-1' }, { id: 'late-2' }]),
        findLapsed: vi.fn().mockResolvedValue(['lapsed-1', 'lapsed-2']),
        countQueuedBefore: vi.fn().mockResolvedValue(0),
      } as unknown as CheckoutIntakeRepositoryPort,
      { expire, resume } as unknown as ProcessCheckoutIntakeUseCase,
      fakePinoLogger({ warn, error }),
    );

    await expect(recover.execute()).resolves.toEqual({ expired: 1, resumed: 1, taken: 0, failed: 2 });

    expect(expire).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledTimes(2);
    // An engine that is down is no fault of the sweep's.
    expect(warn).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledOnce();
  });
});
