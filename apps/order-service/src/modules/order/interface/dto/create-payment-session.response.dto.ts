import { ApiProperty } from '@nestjs/swagger';
import type { PaymentSessionView } from '../../application/use-cases';

// The class name is the OpenAPI schema name, kept from when Payment served this route.
export class CreatePaymentSessionResponseDto {
  @ApiProperty({
    example: '01a2ba95-d0b7-7450-b3d4-8a7aea122401',
    description: 'Id of the PENDING Payment just created',
  })
  paymentId!: string;

  @ApiProperty({ example: 'cs_test_9f8e...', description: 'Gateway session handle (Stripe: cs_...)' })
  providerSessionId!: string;

  @ApiProperty({
    required: false,
    example: 'https://checkout.stripe.test/pay/cs_test_9f8e',
    description: 'Hosted checkout URL (or a VietQR payload for domestic gateways) to redirect the buyer to',
  })
  redirectUrl?: string;

  @ApiProperty({
    required: false,
    description: 'PaymentIntent client_secret, when the gateway flow uses one instead of a redirect',
  })
  clientSecret?: string;

  static from(session: PaymentSessionView): CreatePaymentSessionResponseDto {
    return {
      paymentId: session.paymentId,
      providerSessionId: session.providerSessionId,
      redirectUrl: session.redirectUrl,
      clientSecret: session.clientSecret,
    };
  }
}
