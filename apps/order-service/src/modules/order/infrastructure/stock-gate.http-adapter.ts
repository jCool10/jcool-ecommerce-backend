import type { ConfigService } from '@nestjs/config';
import type { ClsService } from 'nestjs-cls';
import type { PinoLogger } from 'nestjs-pino';
import {
  type GateAdmitBody,
  type GateCancelBody,
  isGateAdmitResponse,
  stockGateRoutes,
} from '@jcool/internal-contracts';
import { toError } from '@jcool/kernel';
import type { CircuitBreakerFactory, OutboundCall } from '@jcool/platform/resilience';
import type { StockGateAdmission, StockGateDecision, StockGatePort } from '../application/ports/stock-gate.port';
import { isInventoryServiceFault, postToInventoryService } from './order-inventory-participant.http-adapter';

// Its own breaker: a gate that is down must not stop the Try, Commit and Release.
export const STOCK_GATE_BREAKER = 'stock_gate';

const LOG_CONTEXT = 'StockGate';
const BREAKER_HEADROOM_MS = 1_000;

export interface StockGateOptions {
  url: string;
  token: string;
  timeoutMs: number;
}

export class StockGateHttpAdapter implements StockGatePort {
  constructor(
    private readonly options: StockGateOptions,
    private readonly breaker: OutboundCall,
    private readonly cls: ClsService,
    private readonly logger: PinoLogger,
  ) {
    logger.setContext(LOG_CONTEXT);
  }

  async admit({ lines, ...admission }: StockGateAdmission): Promise<StockGateDecision> {
    const { orderId } = admission;
    const body: GateAdmitBody = {
      ...admission,
      lines: lines.map(({ skuId, quantity }) => ({ variantId: skuId, quantity })),
    };
    try {
      return await this.post(stockGateRoutes.admit, body, (status, answer) =>
        status === 200 && isGateAdmitResponse(answer) ? answer.decision : undefined,
      );
    } catch (error) {
      this.logger.warn({ orderId, err: toError(error) }, 'stock gate did not answer, checkout goes on without it');
      return 'UNAVAILABLE';
    }
  }

  async cancel(orderId: string): Promise<void> {
    const body: GateCancelBody = { orderId };
    try {
      await this.post(stockGateRoutes.cancel, body, (status) => (status === 204 ? true : undefined));
    } catch (error) {
      this.logger.warn({ orderId, err: toError(error) }, 'stock gate place not cancelled, it lapses on its own');
    }
  }

  private post<T>(path: string, body: unknown, read: (status: number, body: unknown) => T | undefined): Promise<T> {
    return this.breaker.run(() => postToInventoryService(this.options, this.cls, { path, body, read }));
  }
}

export function createStockGateAdapter(
  config: ConfigService,
  breakers: CircuitBreakerFactory,
  cls: ClsService,
  logger: PinoLogger,
): StockGateHttpAdapter {
  const timeoutMs = config.getOrThrow<number>('stockGate.timeoutMs');
  return new StockGateHttpAdapter(
    {
      url: config.getOrThrow<string>('inventoryService.url'),
      token: config.getOrThrow<string>('inventoryService.token'),
      timeoutMs,
    },
    breakers.create(STOCK_GATE_BREAKER, {
      timeoutMs: timeoutMs + BREAKER_HEADROOM_MS,
      isDownstreamFault: isInventoryServiceFault,
    }),
    cls,
    logger,
  );
}
