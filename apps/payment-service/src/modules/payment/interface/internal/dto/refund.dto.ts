import type { RefundBody } from '@jcool/internal-contracts';
import { IsEntityId } from '@jcool/platform/interface';

export class RefundDto implements RefundBody {
  @IsEntityId()
  requestedBy!: string;
}
