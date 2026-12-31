import { ValidateBy } from 'class-validator';
import { parseEntityId } from '@jcool/kernel';

/** For slugs: `GET /products/:idOrSlug` reads anything shaped like an id as one, so such a slug could not be reached. */
export const NotEntityId = (): PropertyDecorator =>
  ValidateBy({
    name: 'notEntityId',
    validator: {
      validate: (value: unknown) => parseEntityId(value) === null,
      defaultMessage: () => '$property must not have the shape of an id',
    },
  });
