import { NotFoundException } from '@nestjs/common';
import { ParseProductIdOrSlugPipe } from './parse-product-id-or-slug.pipe';

describe('ParseProductIdOrSlugPipe', () => {
  const pipe = new ParseProductIdOrSlugPipe();

  it.each([
    '01a2ba95-d0b7-7450-b3d4-8a7aea122401',
    '01a2ba95d0b77450b3d48a7aea122401',
    'wireless-headphones',
    '123',
    'a'.repeat(200),
  ])('accepts %s', (value) => {
    expect(pipe.transform(value)).toBe(value);
  });

  it('gives one product one cache key, however its id is spelled', () => {
    expect(pipe.transform('01A2BA95-D0B7-7450-B3D4-8A7AEA122401')).toBe('01a2ba95-d0b7-7450-b3d4-8a7aea122401');
  });

  it.each(['\0', 'a\0b', '', 'Has Space', 'UPPER', 'a--b', 'a'.repeat(201), undefined])(
    'answers 404 for %j',
    (value) => {
      expect(() => pipe.transform(value)).toThrow(NotFoundException);
    },
  );
});
