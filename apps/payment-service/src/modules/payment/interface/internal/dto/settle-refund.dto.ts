import { IsInt, IsString, Length, Matches, Min } from 'class-validator';
import { MAX_SETTLEMENT_NOTE, type SettleRefundBody } from '@jcool/internal-contracts';
import { IsEntityId } from '@jcool/platform/interface';

export class SettleRefundDto implements SettleRefundBody {
  @IsEntityId()
  settledBy!: string;

  @IsInt()
  @Min(1)
  amountMinor!: number;

  @IsString()
  @Length(1, MAX_SETTLEMENT_NOTE)
  @Matches(/\S/, { message: 'note must not be blank' })
  note!: string;
}
