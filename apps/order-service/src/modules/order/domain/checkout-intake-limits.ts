export interface IntakeOccupancy {
  /** Checkouts waiting for a turn, everyone's. */
  queued: number;
  /** Open checkouts from one client network; 0 when the network is unknown. */
  ofNetwork: number;
  /** What the user's cap counts: orders in flight and open checkouts. */
  ofUser: number;
}

export interface IntakeLimits {
  queued: number;
  /** 0: no limit per network. */
  perNetwork: number;
  perUser: number;
}

export type IntakeRefusal = 'USER_LIMIT' | 'NETWORK_LIMIT' | 'QUEUE_FULL';

/** The limits on one buyer come first: told only that the queue is full, they would keep coming back. */
export function refusalOf({ queued, ofNetwork, ofUser }: IntakeOccupancy, limits: IntakeLimits): IntakeRefusal | null {
  if (ofUser >= limits.perUser) return 'USER_LIMIT';
  if (limits.perNetwork > 0 && ofNetwork >= limits.perNetwork) return 'NETWORK_LIMIT';
  return queued >= limits.queued ? 'QUEUE_FULL' : null;
}
