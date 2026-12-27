import { type AddressInfo, createServer, type Socket } from 'node:net';

const STARTUP_HEADER_BYTES = 4;
const MESSAGE_HEADER_BYTES = 5;

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(MESSAGE_HEADER_BYTES);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/** Length and protocol version, then null-terminated names and values in turn. */
function parseStartup(packet: Buffer): Record<string, string> {
  const fields = packet.toString('utf8', 8).split('\0');
  const parameters: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length && fields[i] !== ''; i += 2) parameters[fields[i]] = fields[i + 1];
  return parameters;
}

const AUTHENTICATION_OK = message('R', Buffer.alloc(4));
const READY_FOR_QUERY = message('Z', Buffer.from('I'));
const COMMAND_COMPLETE = message('C', Buffer.from('OK\0'));

export interface FakePostgresServer {
  readonly connectionString: string;
  /** Every simple query received, in order, across connections. */
  readonly queries: string[];
  /** The settings each connection asked for in its handshake. */
  readonly startupParameters: Record<string, string>[];
  /** Connections accepted since the server started, dropped ones included. */
  readonly connectionCount: () => number;
  /** Severs every open connection without a goodbye, as a killed backend does. */
  dropConnections(): void;
  close(): Promise<void>;
}

/**
 * Speaks just enough of the wire protocol to complete a handshake and acknowledge simple queries
 * with no rows. A query matching `unanswered` is received and never answered.
 */
export async function startFakePostgresServer(options: { unanswered?: RegExp } = {}): Promise<FakePostgresServer> {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  const startupParameters: Record<string, string>[] = [];
  let connections = 0;

  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());

    let started = false;
    let buffered: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        // The startup packet alone carries no type byte.
        const typeBytes = started ? 1 : 0;
        if (buffered.length < typeBytes + STARTUP_HEADER_BYTES) return;
        const end = typeBytes + buffered.readInt32BE(typeBytes);
        if (buffered.length < end) return;
        const packet = buffered.subarray(0, end);
        buffered = buffered.subarray(end);

        if (!started) {
          started = true;
          startupParameters.push(parseStartup(packet));
          socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
        } else if (packet.toString('latin1', 0, 1) === 'Q') {
          const sql = packet.toString('utf8', MESSAGE_HEADER_BYTES, end - 1);
          queries.push(sql);
          if (!options.unanswered?.test(sql)) socket.write(Buffer.concat([COMMAND_COMPLETE, READY_FOR_QUERY]));
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  const dropConnections = (): void => {
    for (const socket of sockets) socket.destroy();
  };

  return {
    connectionString: `postgres://test@127.0.0.1:${port}/test`,
    queries,
    startupParameters,
    connectionCount: () => connections,
    dropConnections,
    close: () => {
      dropConnections();
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
