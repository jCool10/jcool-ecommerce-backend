import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { DrizzleDB, DrizzleTx } from '../../../database';
import { DrizzlePaymentRefundRepository } from './payment-refund.repository';

const NOTE = 'transfer to account 0123456789';

function failingWith(error: Error): DrizzleTx {
  const returning = vi.fn().mockRejectedValue(error);
  return { update: () => ({ set: () => ({ where: () => ({ returning }) }) }) } as unknown as DrizzleTx;
}

describe('DrizzlePaymentRefundRepository.settle', () => {
  // The error reaches the request log and the error tracker, stack, cause and own fields included.
  it('names what the database refused, never the note an admin wrote', async () => {
    const refused = Object.assign(new Error('new row violates check constraint'), {
      code: '23514',
      constraint: 'ck_payment_refunds_settlement',
      detail: `Failing row contains (1, ${NOTE}).`,
    });
    const tx = failingWith(new DrizzleQueryError('update "payment_refunds" set …', [NOTE], refused));
    const settlement = { settledBy: '9002', settledMinor: 150_000, settlementNote: NOTE };

    const error: unknown = await new DrizzlePaymentRefundRepository({} as DrizzleDB)
      .settle(tx, '300001', settlement)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('23514 ck_payment_refunds_settlement');
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(NOTE);
  });
});
