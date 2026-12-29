import { Money } from '@jcool/kernel';
import { describe, expect, it } from 'vitest';
import { LocalCacheStore } from './local-cache.store';

describe('LocalCacheStore', () => {
  it('evicts the least recently used entry past its limit', () => {
    const store = new LocalCacheStore<string>(2);
    store.set('a', '1');
    store.set('b', '2');
    store.get('a');
    store.set('c', '3');

    expect([store.get('a'), store.get('b'), store.get('c')]).toEqual(['1', undefined, '3']);
    expect(store.weight).toBe(2);
  });

  // The caller of a list chooses its page size, so counting pages alone would not bound the memory.
  it('counts a heavy entry against the limit by its weight, and never keeps one above it', () => {
    const store = new LocalCacheStore<string>(100);
    store.set('small', '1');
    store.set('page', '2', 100);
    store.set('huge', '3', 101);

    expect([store.get('small'), store.get('page'), store.get('huge')]).toEqual([undefined, '2', undefined]);
    expect(store.weight).toBe(100);
  });

  it('keeps nothing with a limit of 0', () => {
    const store = new LocalCacheStore<string>(0);
    store.set('a', '1');

    expect(store.get('a')).toBeUndefined();
    expect(store.weight).toBe(0);
  });

  // Every reader gets the same reference, so one that writes to it would change every later answer.
  it('refuses writes to a stored value at any depth', () => {
    const store = new LocalCacheStore<{ items: { name: string; price: Money; at: Date }[] }>(1);
    store.set('page', { items: [{ name: 'Headphones', price: Money.of(199_000, 'VND'), at: new Date(0) }] });

    const page = store.get('page')!;

    expect(() => page.items.push(page.items[0])).toThrow(TypeError);
    expect(() => (page.items[0].name = 'Renamed')).toThrow(TypeError);
    expect(page.items[0].price.amountMinor).toBe(199_000);
    expect(page.items[0].at.toISOString()).toBe('1970-01-01T00:00:00.000Z');
  });
});
