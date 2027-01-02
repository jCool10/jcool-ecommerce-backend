import { type AddressInfo, type Server, type Socket, connect, createServer } from 'node:net';

/** Temporal behind a cable the test can pull and plug back in, on the same port both times. */
export class TemporalCable {
  private readonly sockets = new Set<Socket>();
  private server: Server | undefined;
  private port = 0;

  private constructor(private readonly target: { host: string; port: number }) {}

  static async to(address: string): Promise<TemporalCable> {
    const [host, port] = address.split(':');
    const cable = new TemporalCable({ host, port: Number(port) });
    await cable.plug();
    return cable;
  }

  get address(): string {
    return `127.0.0.1:${this.port}`;
  }

  async plug(): Promise<void> {
    const server = createServer((client) => {
      const upstream = connect(this.target.port, this.target.host);
      for (const socket of [client, upstream]) {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('error', () => undefined);
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve));
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async pull(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
