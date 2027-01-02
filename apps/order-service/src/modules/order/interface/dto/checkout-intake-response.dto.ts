import { ApiProperty } from '@nestjs/swagger';
import type { CheckoutIntakeView } from '../../application/checkout-intake-query.service';
import { CHECKOUT_INTAKE_STATUSES, INTAKE_OUT_OF_STOCK, type CheckoutIntakeStatus } from '../../domain/checkout-intake';

export class CheckoutIntakeResponseDto {
  @ApiProperty({ example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401' })
  id!: string;

  @ApiProperty({
    enum: CHECKOUT_INTAKE_STATUSES,
    example: 'QUEUED',
    description:
      'PLACED, REFUSED and EXPIRED are final. After REFUSED or EXPIRED there is no order; checking out again needs a new Idempotency-Key.',
  })
  status!: CheckoutIntakeStatus;

  @ApiProperty({ type: String, nullable: true, example: null, description: 'The order to pay, once PLACED' })
  orderId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: `Why it was REFUSED: ${INTAKE_OUT_OF_STOCK}`,
  })
  code!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 12,
    description: 'While QUEUED, about how many seconds until its turn. Poll again then rather than every second.',
  })
  estimatedWaitSec!: number | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time', description: 'If its turn has not come by then, it ends EXPIRED' })
  expiresAt!: string;

  static fromView(view: CheckoutIntakeView): CheckoutIntakeResponseDto {
    return { ...view, createdAt: view.createdAt.toISOString(), expiresAt: view.expiresAt.toISOString() };
  }
}
