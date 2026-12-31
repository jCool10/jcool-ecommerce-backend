import { BadRequestException, Injectable, type PipeTransform, applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { ValidateBy, type ValidationOptions, buildMessage } from 'class-validator';
import { isEntityId, parseEntityId } from '@jcool/kernel';

export const IS_ENTITY_ID = 'isEntityId';

const canonical = (value: unknown): unknown => parseEntityId(value) ?? value;

/**
 * For every DTO field that carries an id. It also puts the id in its canonical spelling, before any validator
 * runs, so `@ArrayUnique()` beside it sees two spellings of one id as the duplicate they are.
 */
export function IsEntityId(validationOptions?: ValidationOptions): PropertyDecorator {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) => (Array.isArray(value) ? value.map(canonical) : canonical(value))),
    ValidateBy(
      {
        name: IS_ENTITY_ID,
        validator: {
          validate: isEntityId,
          defaultMessage: buildMessage((prefix) => `${prefix}$property must be an id`, validationOptions),
        },
      },
      validationOptions,
    ),
  );
}

/** For route params: 400 on anything but an id, and the canonical spelling to the handler. */
@Injectable()
export class ParseEntityIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    const id = parseEntityId(value);
    if (id === null) throw new BadRequestException('Validation failed (id is expected)');
    return id;
  }
}
