import type { Response } from 'express';

interface RequestLife {
  closed: boolean;
  handling: boolean;
  slots: Array<() => void>;
}

const lives = new WeakMap<Response, RequestLife>();

/**
 * Counts the requests a limit let in until each is over: its response closed and its handler done.
 * A client that hangs up closes the response at once while the handler works on, so a slot freed on
 * close alone would let any number of handlers run behind clients that left. A handler that never ends
 * keeps its slot, so whatever a handler waits for needs a deadline.
 */
export class InFlightSlots {
  private used = 0;

  constructor(
    private readonly limit: number,
    private readonly onChange?: (inUse: number) => void,
  ) {}

  get inUse(): number {
    return this.used;
  }

  tryTake(res: Response): boolean {
    if (this.used >= this.limit) return false;
    this.change(1);
    const life = lifeOf(res);
    life.slots.push(() => this.change(-1));
    settle(life);
    return true;
  }

  private change(by: 1 | -1): void {
    this.used += by;
    this.onChange?.(this.used);
  }
}

/**
 * Called as the handler is about to run; the caller calls the returned function when it is done.
 * null: the client left before the handler started and the slot is gone, so running it now would be
 * work no limit counts, for an answer nobody reads.
 */
export function startHandling(res: Response): (() => void) | null {
  const life = lives.get(res);
  if (!life) return () => undefined;
  if (life.closed) return null;
  life.handling = true;
  return () => {
    life.handling = false;
    settle(life);
  };
}

function lifeOf(res: Response): RequestLife {
  const known = lives.get(res);
  if (known) return known;
  const life: RequestLife = { closed: res.closed, handling: false, slots: [] };
  lives.set(res, life);
  res.once('close', () => {
    life.closed = true;
    settle(life);
  });
  return life;
}

function settle(life: RequestLife): void {
  if (!life.closed || life.handling) return;
  life.slots.splice(0).forEach((free) => free());
}
