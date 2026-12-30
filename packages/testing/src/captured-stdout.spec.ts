import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { capturedStdout } from './captured-stdout';

const STDOUT = 1;
const write = (fd: number, text: string): Promise<number> =>
  promisify(fs.write)(fd, text) as unknown as Promise<number>;

describe('capturedStdout', () => {
  it('returns what was written to stdout, and answers each write as the real one does', async () => {
    let written = 0;

    const captured = await capturedStdout(async () => {
      written = await write(STDOUT, 'đầu tiên\n');
      await write(STDOUT, 'second\n');
    });

    expect(captured).toBe('đầu tiên\nsecond\n');
    expect(written).toBe(Buffer.byteLength('đầu tiên\n'));
  });

  it('catches a line whose write starts only once the previous one is done', async () => {
    const captured = await capturedStdout(() => {
      fs.write(STDOUT, 'first ', () => fs.write(STDOUT, 'second', () => undefined));
      return Promise.resolve();
    });

    expect(captured).toBe('first second');
  });

  it('lets writes to anything else through', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'captured-stdout-'));
    const file = fs.openSync(join(dir, 'out.txt'), 'w');
    try {
      const captured = await capturedStdout(() => write(file, 'to the file'));

      expect(captured).toBe('');
      expect(fs.readFileSync(join(dir, 'out.txt'), 'utf8')).toBe('to the file');
    } finally {
      fs.closeSync(file);
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('gives stdout back when the run fails', async () => {
    const original = fs.write;

    await expect(capturedStdout(() => Promise.reject(new Error('run failed')))).rejects.toThrow('run failed');

    expect(fs.write).toBe(original);
  });
});
