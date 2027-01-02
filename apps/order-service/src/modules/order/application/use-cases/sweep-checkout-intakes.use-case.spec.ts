import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { useFakeClock } from '@jcool/testing/fake-clock';
import { RetentionSweepRegistry } from '@jcool/platform/retention';
import type { CheckoutIntakeRepositoryPort } from '../ports/checkout-intake-repository.port';
import { SweepCheckoutIntakesUseCase } from './sweep-checkout-intakes.use-case';

const NOW = new Date('2026-10-20T12:00:00.000Z');
const DAY_MS = 86_400_000;

function build(days: number | undefined) {
  const deleteSettledBefore = vi.fn().mockResolvedValue(3);
  const deleteOrderKeysBefore = vi.fn().mockResolvedValue(5);
  const registry = new RetentionSweepRegistry();
  const register = vi.spyOn(registry, 'register');
  const make = () =>
    new SweepCheckoutIntakesUseCase(
      { deleteSettledBefore, deleteOrderKeysBefore } as unknown as CheckoutIntakeRepositoryPort,
      fakeConfigService({ 'retention.checkoutIntakeDays': days }),
      registry,
    );
  return { make, deleteSettledBefore, deleteOrderKeysBefore, register };
}

describe('SweepCheckoutIntakesUseCase', () => {
  useFakeClock(NOW);

  it('deletes settled checkouts and used keys older than the retention, each as a sweep of its own', async () => {
    const { make, deleteSettledBefore, deleteOrderKeysBefore, register } = build(30);
    make().onModuleInit();
    const [intakes, keys] = register.mock.calls.map(([sweep]) => sweep);
    const cutoff = new Date(NOW.getTime() - 30 * DAY_MS);

    expect([intakes.name, keys.name]).toEqual(['order:checkout-intakes', 'order:request-keys']);
    await expect(intakes.sweep(500)).resolves.toBe(3);
    await expect(keys.sweep(500)).resolves.toBe(5);
    expect(deleteSettledBefore).toHaveBeenCalledExactlyOnceWith(cutoff, 500);
    expect(deleteOrderKeysBefore).toHaveBeenCalledExactlyOnceWith(cutoff, 500);
  });

  it('refuses to boot without a retention', () => {
    expect(() => build(undefined).make()).toThrow(/retention.checkoutIntakeDays/);
  });
});
