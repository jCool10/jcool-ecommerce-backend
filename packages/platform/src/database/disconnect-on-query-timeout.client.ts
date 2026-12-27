import type { Socket } from 'node:net';
import { Client } from 'pg';

const isReadTimeout = (error: unknown): error is Error =>
  error instanceof Error && error.message === 'Query read timeout';

/**
 * pg gives up on a query past `query_timeout` but keeps its connection, which still waits for that
 * answer: a ROLLBACK queued behind it never leaves the process, and the pool lends the connection
 * out again. Closing the socket with the timeout as its error fails the ROLLBACK with it too.
 *
 * Only the promise form needs this; `pool.query` uses the callback form and discards the client itself.
 */
export class DisconnectOnQueryTimeoutClient extends Client {
  constructor(...args: ConstructorParameters<typeof Client>) {
    super(...args);
    const query = this.query.bind(this) as (...queryArgs: unknown[]) => unknown;
    this.query = ((...queryArgs: unknown[]) => {
      const result = query(...queryArgs);
      if (result instanceof Promise) {
        result.catch((error: unknown) => {
          if (isReadTimeout(error)) this.socket.destroy(error);
        });
      }
      return result;
    }) as Client['query'];
  }

  // pg-pool closes a client that is slow to connect through the same untyped path.
  private get socket(): Socket {
    return (this as unknown as { connection: { stream: Socket } }).connection.stream;
  }
}
