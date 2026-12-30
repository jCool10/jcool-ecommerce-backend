import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { performance } from 'node:perf_hooks';
import {
  METRICS,
  type MetricsPort,
  type StockReserveStrategy,
  type TccBranchOutcome,
  type TccOp,
} from '@jcool/metrics-port';
import { requireIntConfig } from '@jcool/platform/config';
import type { DrizzleTx } from '../../../database';
import { InsufficientStockError } from '../domain/errors/insufficient-stock.error';
import { ReservationConflictError } from '../domain/errors/reservation-conflict.error';
import { IdMintUnavailableError } from '../domain/errors/id-mint-unavailable.error';
import { ReservationDeadlineError } from '../domain/errors/reservation-deadline.error';
import { decideReservationFence } from '../domain/reservation-order-fence';
import type { ReservationOrderStatus } from '../domain/reservation-order-status';
import { ID_GENERATOR, type IdGeneratorPort } from './ports/id-generator.port';
import type {
  InventoryParticipant,
  ParticipantCommandOutcome,
  TryReserveInput,
  TryReserveOutcome,
} from './public/inventory-participant.port';
import {
  STOCK_REPOSITORY,
  type HoldOptions,
  type ReservationLine,
  type StockRepositoryPort,
  type StockStamp,
} from './ports/stock-repository.port';
import { StockGateService } from './stock-gate.service';

const LOG_CONTEXT = 'InventoryParticipant';

type LockStrategy = StockReserveStrategy;

const RESERVE_METHOD = {
  pessimistic: 'reservePessimistic',
  optimistic: 'reserveOptimistic',
  conditional: 'reserveConditional',
} as const satisfies Record<LockStrategy, keyof StockRepositoryPort>;

type CommandOp = 'commit' | 'release' | 'restock';

const OUTCOME_LABEL: Record<TryReserveOutcome | ParticipantCommandOutcome, TccBranchOutcome> = {
  RESERVED: 'reserved',
  OUT_OF_STOCK: 'out_of_stock',
  CONTENDED: 'contended',
  CONFLICT: 'conflict',
  APPLIED: 'applied',
  IDEMPOTENT: 'idempotent',
};

@Injectable()
export class InventoryParticipantService implements InventoryParticipant {
  private readonly budgetMs: number;
  private readonly strategy: LockStrategy;

  constructor(
    @Inject(STOCK_REPOSITORY) private readonly stockRepo: StockRepositoryPort,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
    private readonly gate: StockGateService,
    @Inject(METRICS) private readonly metrics: MetricsPort,
    config: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    this.budgetMs = requireIntConfig(config, 'inventory.tryLockTimeoutMs', 1);
    this.strategy = config.get<LockStrategy>('inventory.lockStrategy') ?? 'pessimistic';
    logger.setContext(LOG_CONTEXT);
  }

  tryReserve({ orderId, lines, holdUntil }: TryReserveInput): Promise<TryReserveOutcome> {
    return this.observe('try', async () => {
      // Outside the tx: no lock may be held across a network call.
      const reservationIds = await this.mintReservationIds(lines.length);
      // Started after the mint, so a slow id-service cannot spend the lock budget.
      const deadline = Date.now() + this.budgetMs;
      let begunAt: number | undefined;
      let levels: StockStamp[] = [];
      let outcome: TryReserveOutcome;
      try {
        outcome = await this.inTransaction(deadline, async (tx): Promise<TryReserveOutcome> => {
          begunAt = performance.now();
          if (await this.stockRepo.insertHeader(tx, { orderId, holdUntil })) {
            levels = await this.reserve(tx, orderId, lines, { expiresAt: holdUntil, reservationIds });
            return 'RESERVED';
          }

          const header = await this.stockRepo.findHeaderForUpdate(tx, orderId);
          if (!header) {
            throw new Error(`Reservation header of order ${orderId} lost an insert race yet cannot be read`);
          }
          return decideReservationFence('try', header.status).kind === 'conflict' ? 'CONFLICT' : 'RESERVED';
        });
      } catch (error) {
        if (error instanceof InsufficientStockError) {
          const { variantId, requested, available } = error;
          this.logger.warn({ orderId, variantId, requested, available }, 'try refused: insufficient stock');
          return 'OUT_OF_STOCK';
        }
        if (error instanceof ReservationConflictError) {
          return 'CONTENDED';
        }
        throw error;
      } finally {
        if (begunAt !== undefined) {
          this.metrics.observeTryTransaction(this.strategy, secondsSince(begunAt));
        }
      }
      // A repeated Try too: the first one may have died before it settled.
      if (outcome === 'RESERVED') await this.gate.settle(levels, orderId);
      return outcome;
    });
  }

  private async reserve(
    tx: DrizzleTx,
    orderId: string,
    lines: ReservationLine[],
    hold: HoldOptions,
  ): Promise<StockStamp[]> {
    const options: HoldOptions = {
      ...hold,
      onStatement: (outcome) => this.metrics.recordStockReserveStatement(this.strategy, outcome),
    };
    const startedAt = performance.now();
    try {
      return await this.stockRepo[RESERVE_METHOD[this.strategy]](tx, orderId, lines, options);
    } finally {
      this.metrics.observeStockReserveDuration(this.strategy, secondsSince(startedAt));
    }
  }

  private async mintReservationIds(count: number): Promise<string[]> {
    try {
      return await this.idGenerator.mint(count);
    } catch (error) {
      throw new IdMintUnavailableError({ cause: error });
    }
  }

  commit(orderId: string): Promise<ParticipantCommandOutcome> {
    return this.runCommand('commit', orderId);
  }

  release(orderId: string): Promise<ParticipantCommandOutcome> {
    return this.runCommand('release', orderId);
  }

  restock(orderId: string): Promise<ParticipantCommandOutcome> {
    return this.runCommand('restock', orderId);
  }

  async statusOf(orderIds: string[]): Promise<Map<string, ReservationOrderStatus | null>> {
    if (orderIds.length === 0) {
      return new Map();
    }
    const found = await this.stockRepo.findHeaderStatuses(orderIds);
    return new Map(orderIds.map((orderId) => [orderId, found.get(orderId) ?? null]));
  }

  private runCommand(op: CommandOp, orderId: string): Promise<ParticipantCommandOutcome> {
    return this.observe(op, async () => {
      let levels: StockStamp[] = [];
      const deadline = Date.now() + this.budgetMs;
      const outcome = await this.inTransaction(deadline, async (tx): Promise<ParticipantCommandOutcome> => {
        let header = await this.stockRepo.findHeaderForUpdate(tx, orderId);
        if (!header && op === 'release') {
          if (await this.stockRepo.insertFencedHeader(tx, orderId)) {
            return 'APPLIED';
          }
          // Our insert waited on a Try's uncommitted header, and that Try committed.
          header = await this.stockRepo.findHeaderForUpdate(tx, orderId);
        }

        const decision = decideReservationFence(op, header?.status ?? null);
        if (decision.kind !== 'apply') {
          return decision.kind === 'idempotent' ? 'IDEMPOTENT' : 'CONFLICT';
        }
        ({ levels } = await this.moveLines(op, tx, orderId));
        await this.stockRepo.setHeaderStatus(tx, orderId, decision.next);
        return 'APPLIED';
      });
      await this.gate.settle(levels);
      return outcome;
    });
  }

  private moveLines(op: CommandOp, tx: DrizzleTx, orderId: string) {
    switch (op) {
      case 'commit':
        return this.stockRepo.commitReservations(tx, orderId);
      case 'release':
        return this.stockRepo.releaseReservations(tx, orderId);
      case 'restock':
        return this.stockRepo.restockReservations(tx, orderId);
    }
  }

  private inTransaction<T>(deadline: number, work: (tx: DrizzleTx) => Promise<T>): Promise<T> {
    return this.stockRepo.transaction(
      (tx) => {
        // Nothing cuts the wait for a pooled connection short, so check what it left before writing anything.
        if (Date.now() >= deadline) {
          throw new ReservationDeadlineError();
        }
        return work(tx);
      },
      { deadline },
    );
  }

  private async observe<T extends TryReserveOutcome | ParticipantCommandOutcome>(
    op: TccOp,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      const outcome = await run();
      this.metrics.recordTccBranch('inventory', op, OUTCOME_LABEL[outcome]);
      return outcome;
    } catch (error) {
      this.metrics.recordTccBranch('inventory', op, 'error');
      throw error;
    }
  }
}

function secondsSince(startedAt: number): number {
  return (performance.now() - startedAt) / 1000;
}
