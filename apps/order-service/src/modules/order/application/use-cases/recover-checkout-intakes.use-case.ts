import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { toError } from '@jcool/kernel';
import {
  CHECKOUT_INTAKE_REPOSITORY,
  type CheckoutIntakeRepositoryPort,
} from '../ports/checkout-intake-repository.port';
import { CheckoutIntakeNotReadyError, ProcessCheckoutIntakeUseCase } from './process-checkout-intake.use-case';

const LOG_CONTEXT = 'RecoverCheckoutIntakes';
export const OVERDUE_BATCH_SIZE = 100;
// As many as one worker process has in hand, since that is what one dying leaves behind. They run together.
export const LAPSED_BATCH_SIZE = 10;
// A message is normally there within about a second of its checkout.
export const STRANDED_AFTER_MS = 10_000;

export interface RecoverySummary {
  expired: number;
  /** Begun by a worker that is gone. */
  resumed: number;
  /** Waiting for a message that may not come. */
  taken: number;
  /** Overdue or begun, and still open after this pass; the next one tries again. */
  failed: number;
}

/**
 * Keeps the promise that every accepted checkout ends, whatever became of its message: those nobody got to
 * in time expire, those a dead worker had begun are carried on, and those left waiting are taken.
 */
@Injectable()
export class RecoverCheckoutIntakesUseCase {
  constructor(
    @Inject(CHECKOUT_INTAKE_REPOSITORY) private readonly intakes: CheckoutIntakeRepositoryPort,
    private readonly processIntake: ProcessCheckoutIntakeUseCase,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async execute(): Promise<RecoverySummary> {
    const now = new Date();
    const overdue = await this.intakes.findOverdue(now, OVERDUE_BATCH_SIZE);
    const lapsed = await this.intakes.findLapsed(now, LAPSED_BATCH_SIZE);

    let expired = 0;
    for (const intake of overdue) {
      if (await this.attempt(intake.id, () => this.processIntake.expire(intake))) expired += 1;
    }
    const resumed = await Promise.all(lapsed.map((id) => this.attempt(id, () => this.processIntake.resume(id))));

    const succeeded = expired + resumed.filter(Boolean).length;
    return {
      expired,
      resumed: succeeded - expired,
      taken: await this.lendAHand(now, LAPSED_BATCH_SIZE - lapsed.length),
      failed: overdue.length + lapsed.length - succeeded,
    };
  }

  // A message may be lost, or held for a minute in the name of a worker that died. Beside a queue that is merely
  // long this is a few more workers on the same rate.
  private async lendAHand(now: Date, hands: number): Promise<number> {
    const stranded = await this.intakes.countQueuedBefore(new Date(now.getTime() - STRANDED_AFTER_MS));
    const taken = await Promise.all(
      Array.from({ length: Math.min(hands, stranded) }, () => this.attempt(null, () => this.processIntake.takeNext())),
    );
    return taken.filter(Boolean).length;
  }

  // One checkout that cannot be moved on must not keep the others waiting.
  private async attempt(intakeId: string | null, move: () => Promise<unknown>): Promise<boolean> {
    try {
      return (await move()) !== false;
    } catch (error) {
      if (error instanceof CheckoutIntakeNotReadyError) {
        this.logger.warn({ intakeId, err: error }, 'queued checkout not ready yet');
      } else {
        this.logger.error({ intakeId, err: toError(error) }, 'queued checkout could not be recovered');
      }
      return false;
    }
  }
}
