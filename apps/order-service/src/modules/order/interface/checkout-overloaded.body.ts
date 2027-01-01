/** The body of every checkout refused to protect the service, whichever limit refused it. */
export const checkoutOverloadedBody = (path: string, requestId?: string) => ({
  statusCode: 503,
  path,
  timestamp: new Date().toISOString(),
  ...(requestId !== undefined && { requestId }),
  message: 'Checkout is overloaded, retry later',
});
