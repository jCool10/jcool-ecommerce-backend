import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RetentionSweepRegistry, type RetentionSweep } from '@jcool/platform/retention';
import {
  CHECKOUT_INTAKE_REPOSITORY,
  type CheckoutIntakeRepositoryPort,
} from '../ports/checkout-intake-repository.port';

const DAY_MS = 86_400_000;

/** Settled checkouts and used keys, kept for as long as a client may still ask about them. */
@Injectable()
export class SweepCheckoutIntakesUseCase implements OnModuleInit {
  private readonly retentionMs: number;

  constructor(
    @Inject(CHECKOUT_INTAKE_REPOSITORY) private readonly intakes: CheckoutIntakeRepositoryPort,
    config: ConfigService,
    private readonly registry: RetentionSweepRegistry,
  ) {
    this.retentionMs = config.getOrThrow<number>('retention.checkoutIntakeDays') * DAY_MS;
  }

  onModuleInit(): void {
    const sweeps: RetentionSweep[] = [
      {
        name: 'order:checkout-intakes',
        sweep: (batchSize) => this.intakes.deleteSettledBefore(this.cutoff(), batchSize),
      },
      {
        name: 'order:request-keys',
        sweep: (batchSize) => this.intakes.deleteOrderKeysBefore(this.cutoff(), batchSize),
      },
    ];
    for (const sweep of sweeps) this.registry.register(sweep);
  }

  private cutoff(): Date {
    return new Date(Date.now() - this.retentionMs);
  }
}
