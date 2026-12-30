import fs from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { vi } from 'vitest';

const STDOUT = 1;

type WriteCallback = (error: Error | null, written: number) => void;

/** What the app under test logs while `run` runs, read where pino writes it: `fs.write` on file descriptor 1. */
export async function capturedStdout(run: () => Promise<unknown>): Promise<string> {
  const chunks: string[] = [];
  const write = fs.write as (...args: unknown[]) => void;
  const spy = vi.spyOn(fs, 'write').mockImplementation((...args: unknown[]) => {
    if (args[0] !== STDOUT) {
      write(...args);
      return;
    }
    const chunk = Buffer.from(args[1] as string);
    chunks.push(chunk.toString());
    setImmediate(args.at(-1) as WriteCallback, null, chunk.length);
  });
  try {
    await run();
    // A line logged during another's write waits for that write's callback.
    await nextTurn();
    await nextTurn();
  } finally {
    spy.mockRestore();
  }
  return chunks.join('');
}
