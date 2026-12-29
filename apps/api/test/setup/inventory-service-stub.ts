import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_AVAILABILITY_BATCH, type StockAvailability, stockRoutes } from '@jcool/internal-contracts';
import { CONTRACT_LOW_STOCK_THRESHOLD } from '@jcool/internal-contracts/testing';
import { isRoutableId } from '@jcool/id-codec';

/** `hang` never answers, so the caller's timeout is what ends the call. */
export type InventoryFault = number | 'hang';

export interface StubStock {
  onHand: number;
  reserved: number;
}

/**
 * Stands in for the inventory-service on the one route the api calls. One per worker process, started
 * on first use. The shared contract cases run against it as well as against the real service.
 */
export class InventoryServiceStub {
  private readonly stock = new Map<string, StubStock>();
  private readonly hanging = new Set<ServerResponse>();
  private fault: InventoryFault | undefined;
  private delayMs = 0;
  private served = 0;
  private readonly server: Server = createServer((req, res) => void this.handle(req, res));

  static async start(): Promise<InventoryServiceStub> {
    const stub = new InventoryServiceStub();
    await new Promise<void>((resolve) => stub.server.listen(0, '127.0.0.1', resolve));
    // Never the reason a worker stays alive.
    stub.server.unref();
    return stub;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Every request received, answered or not. */
  get calls(): number {
    return this.served;
  }

  setStock(variantId: string, onHand: number, reserved = 0): void {
    this.stock.set(variantId, { onHand, reserved });
  }

  fail(fault: InventoryFault): void {
    this.fault = fault;
  }

  /** Slow enough to answer for concurrent callers to pile up on one call. */
  delay(ms: number): void {
    this.delayMs = ms;
  }

  recover(): void {
    this.fault = undefined;
    this.delayMs = 0;
    for (const res of this.hanging) res.destroy();
    this.hanging.clear();
  }

  reset(): void {
    this.recover();
    this.stock.clear();
    this.served = 0;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.served += 1;
    const body = await jsonOf(req);
    if (this.fault === 'hang') return void this.hanging.add(res);
    if (this.fault !== undefined) return reply(res, this.fault, {});
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));

    if (req.method !== 'POST' || req.url !== stockRoutes.availability) return reply(res, 404, {});
    if (req.headers.authorization !== `Bearer ${process.env.INVENTORY_SERVICE_TOKEN}`) return reply(res, 401, {});
    const variantIds = (body as { variantIds?: unknown } | null)?.variantIds;
    if (!isBatch(variantIds)) return reply(res, 400, {});
    reply(res, 200, { levels: Object.fromEntries(variantIds.map((id) => [id, this.levelOf(id)])) });
  }

  private levelOf(variantId: string): StockAvailability {
    const { onHand, reserved } = this.stock.get(variantId) ?? { onHand: 0, reserved: 0 };
    const available = onHand - reserved;
    if (available <= 0) return 'OUT_OF_STOCK';
    return available <= CONTRACT_LOW_STOCK_THRESHOLD ? 'LOW_STOCK' : 'IN_STOCK';
  }
}

function isBatch(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_AVAILABILITY_BATCH &&
    value.every((id) => typeof id === 'string' && isRoutableId(id))
  );
}

async function jsonOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

let started: Promise<InventoryServiceStub> | undefined;

export function inventoryServiceStub(): Promise<InventoryServiceStub> {
  started ??= InventoryServiceStub.start();
  return started;
}
