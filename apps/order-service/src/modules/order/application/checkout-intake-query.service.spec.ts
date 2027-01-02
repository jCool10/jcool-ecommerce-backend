import { NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import type { CheckoutIntake } from '../domain/checkout-intake';
import { CheckoutIntakeQueryService } from './checkout-intake-query.service';
import type { CheckoutIntakeRepositoryPort } from './ports/checkout-intake-repository.port';

const intake = (over: Partial<CheckoutIntake> = {}): CheckoutIntake => ({
  id: 'intake-1',
  userId: 'user-1',
  idempotencyKey: 'key-1',
  status: 'QUEUED',
  code: null,
  orderId: 'order-1',
  currency: 'VND',
  lines: [],
  createdAt: new Date('2026-10-20T12:00:00.000Z'),
  expiresAt: new Date('2026-10-20T12:01:15.000Z'),
  leaseUntil: null,
  ...over,
});

function build({ admitPerSec = 8, found = null as CheckoutIntake | null, ahead = 0 } = {}) {
  const findForUser = vi.fn().mockResolvedValue(found);
  const countAhead = vi.fn().mockResolvedValue(ahead);
  const service = new CheckoutIntakeQueryService(
    { findForUser, countAhead } as unknown as CheckoutIntakeRepositoryPort,
    fakeConfigService({ checkoutSaga: { admitPerSec } }),
  );
  return { service, findForUser, countAhead };
}

describe('CheckoutIntakeQueryService', () => {
  it.each([
    { ahead: 0, seconds: 1 },
    { ahead: 7, seconds: 1 },
    { ahead: 8, seconds: 2 },
    { ahead: 479, seconds: 60 },
  ])('tells a buyer with $ahead ahead to expect $seconds s at 8 a second', async ({ ahead, seconds }) => {
    const { service } = build({ ahead });

    await expect(service.toView(intake())).resolves.toMatchObject({ estimatedWaitSec: seconds });
  });

  it('counts who is ahead only when that is not known yet', async () => {
    const { service, countAhead } = build({ ahead: 100 });

    await expect(service.toView(intake(), 15)).resolves.toMatchObject({ estimatedWaitSec: 2 });
    expect(countAhead).not.toHaveBeenCalled();
  });

  it('makes no guess once the rate is no longer limited', async () => {
    const { service } = build({ admitPerSec: 0 });

    await expect(service.toView(intake())).resolves.toMatchObject({ estimatedWaitSec: null });
  });

  it.each([
    { status: 'QUEUED', orderId: null },
    { status: 'PROCESSING', orderId: null },
    { status: 'REFUSED', orderId: null },
    { status: 'EXPIRED', orderId: null },
    { status: 'PLACED', orderId: 'order-1' },
  ] as const)('shows order id $orderId for a checkout that is $status', async ({ status, orderId }) => {
    const { service } = build();

    await expect(service.toView(intake({ status }))).resolves.toMatchObject({ status, orderId });
  });

  it('looks a checkout up as its buyer, and knows of none otherwise', async () => {
    const { service, findForUser } = build();

    await expect(service.getOne('user-2', 'intake-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(findForUser).toHaveBeenCalledExactlyOnceWith('intake-1', 'user-2');
  });

  it('answers the buyer with the view', async () => {
    const { service } = build({ found: intake({ status: 'REFUSED', code: 'OUT_OF_STOCK' }) });

    await expect(service.getOne('user-1', 'intake-1')).resolves.toMatchObject({
      id: 'intake-1',
      code: 'OUT_OF_STOCK',
      estimatedWaitSec: null,
    });
  });
});
