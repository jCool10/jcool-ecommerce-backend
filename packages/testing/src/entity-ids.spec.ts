import { describe, expect, it } from 'vitest';
import { validate } from 'uuid';
import { MINTED_ID, NOT_ENTITY_IDS, RecordingIdGenerator, sampleId, testId } from './entity-ids';

describe('entity id helpers', () => {
  it('gives the same id for the same number, rising with it', () => {
    const ids = [0, 1, 9, 10, 255, 256].map(sampleId);

    expect(sampleId(7)).toBe(sampleId(7));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('makes ids of the shape a service mints', () => {
    expect(sampleId(1)).toMatch(MINTED_ID);
    expect(testId()).toMatch(MINTED_ID);
    expect(testId()).not.toBe(testId());
  });

  it('mints sample ids in order and records each request', async () => {
    const ids = new RecordingIdGenerator();

    await expect(ids.mint()).resolves.toEqual([sampleId(0)]);
    await expect(ids.mint(2)).resolves.toEqual([sampleId(1), sampleId(2)]);
    expect(ids.requests).toEqual([1, 2]);
  });

  it('lists only strings that are no uuid', () => {
    expect(NOT_ENTITY_IDS.filter((value) => validate(value))).toEqual([]);
  });
});
