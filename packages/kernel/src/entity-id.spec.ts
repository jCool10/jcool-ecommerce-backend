import { describe, expect, it } from 'vitest';
import { isEntityId, parseEntityId } from './entity-id';

const ID = '01a2ba95-d0b7-7450-b3d4-8a7aea122401';
const NOT_IDS: unknown[] = [
  '',
  'sku-1',
  '137465797020397179',
  ID.replaceAll('-', ''),
  `{${ID}}`,
  `urn:uuid:${ID}`,
  ` ${ID}`,
  `${ID}\n`,
  `${ID}\u0000`,
  `${ID}' OR '1'='1`,
  ID.replace('0', 'g'),
  42,
  null,
  undefined,
  {},
  [ID],
];

describe('parseEntityId', () => {
  it('gives every spelling of an id the one Postgres returns', () => {
    expect(parseEntityId(ID)).toBe(ID);
    expect(parseEntityId(ID.toUpperCase())).toBe(ID);
  });

  it('takes any version of UUID', () => {
    const random = '9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
    expect(parseEntityId(random)).toBe(random);
  });

  it('refuses everything else, what Postgres would read included', () => {
    for (const value of NOT_IDS) expect(parseEntityId(value)).toBeNull();
  });
});

describe('isEntityId', () => {
  it('takes only the spelling used inside', () => {
    expect(isEntityId(ID)).toBe(true);
    expect(isEntityId(ID.toUpperCase())).toBe(false);
    for (const value of NOT_IDS) expect(isEntityId(value)).toBe(false);
  });
});
