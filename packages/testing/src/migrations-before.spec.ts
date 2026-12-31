import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrationsBefore } from './migrations-before';

describe('migrationsBefore', () => {
  const made: string[] = [];

  function folderOf(tags: string[]): string {
    const folder = mkdtempSync(join(tmpdir(), 'migrations-'));
    made.push(folder);
    mkdirSync(join(folder, 'meta'));
    for (const tag of tags) writeFileSync(join(folder, `${tag}.sql`), 'select 1;');
    const entries = tags.map((tag, idx) => ({ idx, tag }));
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ version: '7', entries }));
    return folder;
  }

  afterEach(() => {
    for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  it('copies the folder with a journal that stops before the tag, leaving the original alone', () => {
    const folder = folderOf(['0000_a', '0001_b', '0002_c']);

    const copy = migrationsBefore(folder, '0001_b');
    made.push(copy);

    const journal = (of: string) => JSON.parse(readFileSync(join(of, 'meta', '_journal.json'), 'utf8')) as unknown;
    expect(journal(copy)).toEqual({ version: '7', entries: [{ idx: 0, tag: '0000_a' }] });
    expect(readFileSync(join(copy, '0000_a.sql'), 'utf8')).toBe('select 1;');
    expect(journal(folder)).toMatchObject({ entries: { length: 3 } });
  });

  it('refuses a tag the folder does not have', () => {
    expect(() => migrationsBefore(folderOf(['0000_a']), '0009_z')).toThrow('no migration 0009_z');
  });
});
