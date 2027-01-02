import { describe, expect, it } from 'vitest';
import { prefersAsync } from './prefer-async';

describe('prefersAsync', () => {
  it.each([
    'respond-async',
    'Respond-Async',
    'return=minimal, respond-async',
    'respond-async; wait=10',
    'wait=5,respond-async',
  ])('reads %j as a request to be queued', (prefer) => {
    expect(prefersAsync({ prefer })).toBe(true);
  });

  it.each([undefined, '', 'return=minimal', 'respond-asynchronously', 'x-respond-async'])(
    'reads %j as no such request',
    (prefer) => {
      expect(prefersAsync({ prefer })).toBe(false);
    },
  );
});
