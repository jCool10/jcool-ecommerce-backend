export const isDisputeEvent = (type: string): boolean => type.startsWith('charge.dispute.');

/** Only the dispute's id is taken from the body, for the same reason as a refund's: see `readRefundEvent`. */
export function readDisputeEvent(payload: unknown): { disputeId?: string } {
  const dispute = asRecord(asRecord(asRecord(payload)?.data)?.object);
  const id = dispute?.id;
  // `dp_` on disputes from before Stripe renamed the prefix.
  return typeof id === 'string' && /^d[up]_/.test(id) ? { disputeId: id } : {};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}
