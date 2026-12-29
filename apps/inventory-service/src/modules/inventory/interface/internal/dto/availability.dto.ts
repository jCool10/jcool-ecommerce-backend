import { ArrayMaxSize, ArrayNotEmpty, IsArray } from 'class-validator';
import { type AvailabilityBody, MAX_AVAILABILITY_BATCH } from '@jcool/internal-contracts';
import { IsSnowflakeId } from '@jcool/platform/interface';

export class AvailabilityDto implements AvailabilityBody {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_AVAILABILITY_BATCH)
  @IsSnowflakeId({ each: true })
  variantIds!: string[];
}
