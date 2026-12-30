import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsString, Length, Matches, Min } from 'class-validator';
import { MAX_SETTLEMENT_NOTE } from '@jcool/internal-contracts';

export class SettleRefundDebtDto {
  @ApiProperty({
    example: 150_000,
    minimum: 1,
    description: 'What the buyer was paid, in minor units; at least what is owed',
  })
  @IsInt()
  @Min(1)
  amountMinor!: number;

  @ApiProperty({
    example: 'Bank transfer FT26123456',
    minLength: 1,
    maxLength: MAX_SETTLEMENT_NOTE,
    description: 'How the buyer was paid, for whoever audits it later',
  })
  @IsString()
  @Length(1, MAX_SETTLEMENT_NOTE)
  @Matches(/\S/, { message: 'note must not be blank' })
  note!: string;
}
