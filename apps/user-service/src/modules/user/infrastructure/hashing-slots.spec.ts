import { describe, expect, it } from 'vitest';
import { PasswordHasherBusyError } from '../application/ports';
import { HashingSlots } from './hashing-slots';

/** A task that ends only when told to, and records when it started. */
function held(started: string[], name: string) {
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => (finish = resolve));
  const task = (): Promise<string> => {
    started.push(name);
    return ended.then(() => name);
  };
  return { task, finish };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('HashingSlots', () => {
  it('runs up to its limit at once and the rest in the order they came', async () => {
    const slots = new HashingSlots(2, 10);
    const started: string[] = [];
    const tasks = ['a', 'b', 'c', 'd'].map((name) => held(started, name));
    const results = tasks.map(({ task }) => slots.run(task));
    await settle();
    expect(started).toEqual(['a', 'b']);

    tasks[1].finish();
    await settle();
    expect(started).toEqual(['a', 'b', 'c']);

    for (const { finish } of tasks) finish();
    await expect(Promise.all(results)).resolves.toEqual(['a', 'b', 'c', 'd']);
  });

  it('refuses at once what its queue cannot hold, and takes work again after', async () => {
    const slots = new HashingSlots(1, 1);
    const started: string[] = [];
    const [running, queued] = [held(started, 'running'), held(started, 'queued')];
    const results = [slots.run(running.task), slots.run(queued.task)];

    await expect(slots.run(() => Promise.resolve('late'))).rejects.toBeInstanceOf(PasswordHasherBusyError);

    running.finish();
    queued.finish();
    await Promise.all(results);
    await expect(slots.run(() => Promise.resolve('next'))).resolves.toBe('next');
  });

  it('gives the slot back when a hash fails', async () => {
    const slots = new HashingSlots(1, 0);

    await expect(slots.run(() => Promise.reject(new Error('out of memory')))).rejects.toThrow('out of memory');

    await expect(slots.run(() => Promise.resolve('next'))).resolves.toBe('next');
  });
});
