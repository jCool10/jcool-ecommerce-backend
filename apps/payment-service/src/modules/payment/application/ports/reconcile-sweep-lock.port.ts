export const RECONCILE_SWEEP_LOCK = Symbol('RECONCILE_SWEEP_LOCK');

export type LockedRun<T> = { ran: true; value: T } | { ran: false };

/** One reconcile sweep at a time across every replica on the database; the others are told so instead of waiting. */
export interface ReconcileSweepLockPort {
  tryRun<T>(work: () => Promise<T>): Promise<LockedRun<T>>;
}
