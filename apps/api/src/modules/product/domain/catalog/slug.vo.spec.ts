import { Slug } from './slug.vo';
import { DomainError } from '@jcool/kernel';

describe('Slug', () => {
  it('trims and lowercases a kebab slug', () => {
    expect(Slug.of('  Wireless-Headphones  ').value).toBe('wireless-headphones');
  });

  it('refuses anything that is not lowercase alphanumeric with single hyphens', () => {
    const refused = ['', '   ', 'wireless headphones', 'slug_with_underscore', '-lead', 'trail-', 'double--hyphen'];

    for (const raw of refused) {
      expect(() => Slug.of(raw), JSON.stringify(raw)).toThrow(DomainError);
    }
  });

  it('refuses a slug the product route would read as an id', () => {
    expect(() => Slug.of('01A2BA95-d0b7-7450-b3d4-8a7aea122401')).toThrow(DomainError);
    expect(Slug.of('01a2ba95d0b77450b3d48a7aea122401').value).toBe('01a2ba95d0b77450b3d48a7aea122401');
  });
});
