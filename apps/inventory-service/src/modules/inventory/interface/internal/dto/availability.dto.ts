import { ArrayMaxSize, ArrayNotEmpty, IsArray } from 'class-validator';
import { type AvailabilityBody, MAX_AVAILABILITY_BATCH } from '@jcool/internal-contracts';
import { IsEntityId } from '@jcool/platform/interface';

export class AvailabilityDto implements AvailabilityBody {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_AVAILABILITY_BATCH)
  @IsEntityId({ each: true })
  variantIds!: string[];
}
