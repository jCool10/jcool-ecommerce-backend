import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Journal {
  entries: { tag: string }[];
}

/**
 * Copies a drizzle migrations folder to a temporary one that stops right before `tag`, so a spec can fill a
 * database as the migration will find it. The caller removes the copy.
 */
export function migrationsBefore(folder: string, tag: string): string {
  const copy = mkdtempSync(join(tmpdir(), 'migrations-before-'));
  cpSync(folder, copy, { recursive: true });

  const path = join(copy, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(path, 'utf8')) as Journal;
  const end = journal.entries.findIndex((entry) => entry.tag === tag);
  if (end < 0) throw new Error(`no migration ${tag} in ${folder}`);
  writeFileSync(path, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
  return copy;
}
