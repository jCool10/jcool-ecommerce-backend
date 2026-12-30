import { EventEmitter } from 'node:events';
import type { ExecutionContext } from '@nestjs/common';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import type { Response } from 'express';
import { lastValueFrom, Subject, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { InFlightInterceptor } from './in-flight.interceptor';
import { InFlightSlots } from './in-flight-slots';

const newResponse = () => new EventEmitter() as unknown as Response;

function contextOf(res: Response): ExecutionContext {
  const context = new ExecutionContextHost([{}, res]);
  context.setType('http');
  return context;
}

function run(res: Response, handle: () => Observable<unknown>) {
  const handler = vi.fn(handle);
  const settled = lastValueFrom(new InFlightInterceptor().intercept(contextOf(res), { handle: handler }), {
    defaultValue: undefined,
  });
  return { handler, settled };
}

describe('InFlightSlots', () => {
  it('keeps the slot of a client that left until its handler is done', async () => {
    const slots = new InFlightSlots(1);
    const res = newResponse();
    const work = new Subject<unknown>();
    expect(slots.tryTake(res)).toBe(true);
    const { settled } = run(res, () => work);

    res.emit('close');
    expect(slots.tryTake(newResponse())).toBe(false);

    work.complete();
    await settled;
    expect(slots.tryTake(newResponse())).toBe(true);
  });

  it('keeps the slot of a finished handler until its response has closed', async () => {
    const slots = new InFlightSlots(1);
    const res = newResponse();
    const work = new Subject<unknown>();
    slots.tryTake(res);
    const { settled } = run(res, () => work);

    work.complete();
    await settled;
    expect(slots.tryTake(newResponse())).toBe(false);

    res.emit('close');
    expect(slots.tryTake(newResponse())).toBe(true);
  });

  it('frees the slot of a handler that failed after its client left', async () => {
    const slots = new InFlightSlots(1);
    const res = newResponse();
    slots.tryTake(res);
    res.emit('close');
    expect(slots.inUse).toBe(0);

    const failing = newResponse();
    slots.tryTake(failing);
    const { settled } = run(failing, () => throwError(() => new Error('boom')));
    await expect(settled).rejects.toThrow('boom');
    failing.emit('close');

    expect(slots.inUse).toBe(0);
  });

  it('frees a slot once, however often the response closes', () => {
    const slots = new InFlightSlots(2);
    const res = newResponse();
    slots.tryTake(res);
    slots.tryTake(newResponse());

    res.emit('close');
    res.emit('close');

    expect(slots.inUse).toBe(1);
  });

  it('never starts the handler of a request whose slot is already gone', async () => {
    const slots = new InFlightSlots(1);
    const res = newResponse();
    slots.tryTake(res);
    res.emit('close');

    const { handler, settled } = run(res, () => new Subject());
    await settled;

    expect(handler).not.toHaveBeenCalled();
    expect(slots.inUse).toBe(0);
  });

  it('settles every limit one request holds a slot of', async () => {
    const whole = new InFlightSlots(5);
    const checkouts = new InFlightSlots(5);
    const res = newResponse();
    whole.tryTake(res);
    checkouts.tryTake(res);
    const work = new Subject<unknown>();
    const { settled } = run(res, () => work);

    res.emit('close');
    expect([whole.inUse, checkouts.inUse]).toEqual([1, 1]);

    work.complete();
    await settled;
    expect([whole.inUse, checkouts.inUse]).toEqual([0, 0]);
  });

  it('runs a request no limit counts, client gone or not', () => {
    const res = newResponse();
    res.emit('close');
    const { handler } = run(res, () => new Subject());

    expect(handler).toHaveBeenCalledOnce();
  });

  it('never has more handlers running than slots, however many clients leave', async () => {
    const slots = new InFlightSlots(2);
    const works: Subject<unknown>[] = [];
    let refused = 0;
    let running = 0;
    let peak = 0;
    const settles: Promise<unknown>[] = [];

    for (let i = 0; i < 20; i += 1) {
      const res = newResponse();
      if (!slots.tryTake(res)) {
        refused += 1;
        continue;
      }
      const work = new Subject<unknown>();
      works.push(work);
      running += 1;
      peak = Math.max(peak, running);
      settles.push(run(res, () => work).settled.then(() => (running -= 1)));
      res.emit('close');
    }

    expect(peak).toBe(2);
    expect(refused).toBe(18);
    works.forEach((work) => work.complete());
    await Promise.all(settles);
    expect(slots.inUse).toBe(0);
  });

  it('keeps no slot for a response that had closed before the limit saw it', () => {
    const slots = new InFlightSlots(1);
    const res = Object.assign(newResponse(), { closed: true });

    slots.tryTake(res);

    expect(slots.inUse).toBe(0);
  });
});
