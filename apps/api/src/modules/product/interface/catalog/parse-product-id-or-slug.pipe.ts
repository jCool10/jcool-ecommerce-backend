import { Injectable, NotFoundException, type PipeTransform } from '@nestjs/common';
import { parseEntityId } from '@jcool/kernel';
import { SLUG_PATTERN } from './dto/create-category.dto';

const MAX_SLUG_LENGTH = 200;

/**
 * Anything that is neither an id nor a slug can never name a product, so it answers 404 before
 * reaching the cache key or Postgres (which rejects a NUL byte in text).
 */
@Injectable()
export class ParseProductIdOrSlugPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    // First, because a lower-case id also matches the slug pattern.
    const id = parseEntityId(value);
    if (id !== null) {
      return id;
    }
    if (typeof value === 'string' && value.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(value)) {
      return value;
    }
    throw new NotFoundException('Product not found');
  }
}
