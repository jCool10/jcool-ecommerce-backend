import { v7 } from 'uuid';

/** A fixed id, distinct per `n` and rising with it. */
export function sampleId(n = 0): string {
  return `01a2ba95-d0b7-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/** An id nothing else holds, for rows a spec writes straight to a database. Later ones sort higher. */
export function testId(): string {
  return v7();
}

/** What a service mints. Row ids elsewhere may be any UUID version, so only specs of the minting ask for this. */
export const MINTED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Lists the id columns of a database that are still numbers. */
export const NUMERIC_ID_COLUMNS = `
  SELECT table_name, column_name FROM information_schema.columns
   WHERE table_schema = 'public' AND column_name ~ '(^|_)(id|by)$' AND data_type = 'bigint'`;

/** Stands in for a service's id generator: mints `sampleId(0)`, `sampleId(1)`, … and records each request. */
export class RecordingIdGenerator {
  readonly requests: number[] = [];
  private minted = 0;

  mint(count = 1): Promise<string[]> {
    this.requests.push(count);
    return Promise.resolve(Array.from({ length: count }, () => sampleId(this.minted++)));
  }
}

/** Strings that are no entity id, for asserting that a route answers 4xx and never reaches a uuid column. */
export const NOT_ENTITY_IDS = [
  'not-an-id',
  '137465797020397179',
  '01a2ba95d0b770008000000000000001',
  '{01a2ba95-d0b7-7000-8000-000000000001}',
  'urn:uuid:01a2ba95-d0b7-7000-8000-000000000001',
  '01a2ba95-d0b7-7000-8000-000000000001\u0000',
];
