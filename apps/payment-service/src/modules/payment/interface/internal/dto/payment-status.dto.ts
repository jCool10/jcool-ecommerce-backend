import { ArrayMaxSize, ArrayNotEmpty, IsArray } from 'class-validator';
import { MAX_STATUS_BATCH, type PaymentStatusBody } from '@jcool/internal-contracts';
import { IsEntityId } from '@jcool/platform/interface';

export class PaymentStatusDto implements PaymentStatusBody {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_STATUS_BATCH)
  @IsEntityId({ each: true })
  orderIds!: string[];
}
