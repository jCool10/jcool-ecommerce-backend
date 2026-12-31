import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isEntityId } from '@jcool/kernel';
import { UuidV7Generator } from './uuid-v7.generator';

const isRising = (ids: string[]) => ids.every((id, i) => i === 0 || ids[i - 1] < id);

describe('UuidV7Generator', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('mints as many version 7 ids as asked, one by default, in the canonical spelling', async () => {
    const ids = new UuidV7Generator();

    expect(await ids.mint()).toHaveLength(1);
    const minted = await ids.mint(100);
    expect(minted).toHaveLength(100);
    expect(minted.every(isEntityId)).toBe(true);
    expect(minted.every((id) => id[14] === '7')).toBe(true);
    expect(await ids.mint(0)).toEqual([]);
  });

  it('keeps ids rising within one millisecond and across a clock that steps back', async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ['Date'] });
    const ids = new UuidV7Generator();

    const minted = await ids.mint(20_000);
    vi.setSystemTime(Date.UTC(2030, 0, 1) - 60_000);
    minted.push(...(await ids.mint(20_000)));

    expect(isRising(minted)).toBe(true);
    expect(new Set(minted).size).toBe(minted.length);
  });

  // Each worker loads the library afresh, as each replica of a service does, with the clock stopped at the
  // same millisecond: nothing but the random bits keeps their ids apart.
  it('repeats no id across processes that mint in the same millisecond', async () => {
    const PROCESSES = 4;
    const PER_PROCESS = 250_000;
    const source = `
      const { parentPort, workerData } = require('node:worker_threads');
      Date.now = () => ${Date.UTC(2030, 0, 1)};
      const { v7 } = require(workerData);
      parentPort.postMessage(Array.from({ length: ${PER_PROCESS} }, () => v7()));
    `;
    const library = createRequire(__filename).resolve('uuid');
    const batches = await Promise.all(
      Array.from(
        { length: PROCESSES },
        () =>
          new Promise<string[]>((resolve, reject) => {
            const worker = new Worker(source, { eval: true, workerData: library });
            worker.once('message', resolve);
            worker.once('error', reject);
          }),
      ),
    );

    const all = new Set<string>();
    for (const batch of batches) for (const id of batch) all.add(id);
    expect(all.size).toBe(PROCESSES * PER_PROCESS);
  }, 30_000);
});
