import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { type GateAdmitBody, type GateCancelBody, MAX_GATE_HOLD_MS, MIN_GATE_HOLD_MS } from '@jcool/internal-contracts';
import { IsSnowflakeId } from '@jcool/platform/interface';
import { MAX_RESERVATION_LINES } from '../../../domain/stock-limits';
import { ReservationLineDto } from './try-reservation.dto';

export class GateAdmitDto implements GateAdmitBody {
  @IsSnowflakeId()
  orderId!: string;

  @IsSnowflakeId()
  userId!: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_RESERVATION_LINES)
  @ArrayUnique((line: ReservationLineDto | null) => line?.variantId, { message: 'lines must name each variant once' })
  @ValidateNested({ each: true })
  @Type(() => ReservationLineDto)
  lines!: ReservationLineDto[];

  @IsInt()
  @Min(1)
  userLimit!: number;

  @IsInt()
  @Min(MIN_GATE_HOLD_MS)
  @Max(MAX_GATE_HOLD_MS)
  holdMs!: number;

  @IsOptional()
  @IsBoolean()
  audit?: boolean;
}

export class GateCancelDto implements GateCancelBody {
  @IsSnowflakeId()
  orderId!: string;
}
