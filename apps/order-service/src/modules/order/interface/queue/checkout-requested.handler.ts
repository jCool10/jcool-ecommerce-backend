import { Injectable } from '@nestjs/common';
import { ProcessCheckoutIntakeUseCase } from '../../application/use-cases';

/**
 * The message only says that one more checkout waits; the one taken is whichever has waited longest. Runs before
 * the inbox claim, as it waits seconds for a turn and a Try: a message delivered twice finds nothing left to take.
 */
@Injectable()
export class CheckoutRequestedHandler {
  constructor(private readonly processIntake: ProcessCheckoutIntakeUseCase) {}

  async process(): Promise<void> {
    await this.processIntake.takeNext();
  }
}
