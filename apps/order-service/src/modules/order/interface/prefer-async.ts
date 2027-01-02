import type { IncomingHttpHeaders } from 'node:http';

export const RESPOND_ASYNC = 'respond-async';

/** Whether the client asked for `Prefer: respond-async` (RFC 7240). A preference, which the server may ignore. */
export function prefersAsync({ prefer }: IncomingHttpHeaders): boolean {
  const values = Array.isArray(prefer) ? prefer.join(',') : (prefer ?? '');
  return values.split(',').some((preference) => preference.split(';')[0].trim().toLowerCase() === RESPOND_ASYNC);
}
