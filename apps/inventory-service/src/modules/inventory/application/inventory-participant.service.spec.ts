import { describe, expect, it, vi } from 'vitest';
import { fakeConfigService } from '@jcool/testing/fake-config.service';
import { useFakeClock } from '@jcool/testing/fake-clock';
import { fakeMetricsPort } from '@jcool/testing/fake-metrics-port';
import { fakePinoLogger } from '@jcool/testing/fake-pino-logger';
import type { DrizzleTx } from '../../../database';
import { InsufficientStockError } from '../domain/errors/insufficient-stock.error';
import { IdMintUnavailableError } from '../domain/errors/id-mint-unavailable.error';
import { ReservationConflictError } from '../domain/errors/reservation-conflict.error';
import { ReservationDeadlineError } from '../domain/errors/reservation-deadline.error';
import { ReservationTimeoutError } from '../domain/errors/reservation-timeout.error';
import type { ReservationOrderStatus } from '../domain/reservation-order-status';
import { FAKE_TX, fakeStockRepository } from '../testing/stock-port.doubles';
import type { IdGeneratorPort } from './ports/id-generator.port';
import type { StockRepositoryPort, StockTransactionOptions } from './ports/stock-repository.port';
import { InventoryParticipantService } from './inventory-participant.service';
import type { StockGateService } from './stock-gate.service';

const NOW = new Date('2026-10-20T10:00:00.000Z');
const BUDGET_MS = 2_000;
const ORDER = '6627369374971904';
const LINES = [
  { variantId: '6627369380742144', quantity: 2 },
  { variantId: '6627369380742145', quantity: 1 },
];
const HOLD_UNTIL = new Date('2026-10-20T12:00:00.000Z');
const IDS = ['6627369380742200', '6627369380742201'];

function build(repo: Partial<StockRepositoryPort> = {}, strategy = 'pessimistic') {
  const mint = vi.fn<IdGeneratorPort['mint']>().mockResolvedValue(IDS);
  const transaction = vi.fn((work: (tx: DrizzleTx) => Promise<unknown>, _options?: StockTransactionOptions) =>
    work(FAKE_TX),
  );
  const stockRepo = fakeStockRepository({ transaction: transaction as StockRepositoryPort['transaction'], ...repo });
  const metrics = fakeMetricsPort();
  const warn = vi.fn();
  const settle = vi.fn<StockGateService['settle']>().mockResolvedValue(undefined);
  const service = new InventoryParticipantService(
    stockRepo,
    { mint },
    { settle } as unknown as StockGateService,
    metrics,
    fakeConfigService({ 'inventory.lockStrategy': strategy, 'inventory.tryLockTimeoutMs': BUDGET_MS }),
    fakePinoLogger({ warn }),
  );
  return { service, stockRepo, transaction, mint, metrics, warn, settle };
}

const header = (status: ReservationOrderStatus) => Promise.resolve({ status, holdUntil: HOLD_UNTIL });

describe('InventoryParticipantService', () => {
  useFakeClock(NOW);

  describe('tryReserve', () => {
    it('reserves with the minted ids and the hold deadline once the header is new', async () => {
      const reservePessimistic = vi.fn().mockResolvedValue([]);
      const insertHeader = vi.fn().mockResolvedValue(true);
      const { service, metrics } = build({ reservePessimistic, insertHeader });

      await expect(service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).resolves.toBe(
        'RESERVED',
      );

      expect(insertHeader).toHaveBeenCalledWith(FAKE_TX, { orderId: ORDER, holdUntil: HOLD_UNTIL });
      expect(reservePessimistic).toHaveBeenCalledWith(
        FAKE_TX,
        ORDER,
        LINES,
        expect.objectContaining({ expiresAt: HOLD_UNTIL, reservationIds: IDS }),
      );
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'try', 'reserved');
    });

    it.each([
      ['pessimistic', 'reservePessimistic'],
      ['optimistic', 'reserveOptimistic'],
      ['conditional', 'reserveConditional'],
    ] as const)('takes the %s path when configured', async (strategy, method) => {
      const methods = {
        reservePessimistic: vi.fn().mockResolvedValue([]),
        reserveOptimistic: vi.fn().mockResolvedValue([]),
        reserveConditional: vi.fn().mockResolvedValue([]),
      };
      const { service } = build(methods, strategy);

      await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

      expect(Object.entries(methods).filter(([, reserve]) => reserve.mock.calls.length > 0)).toEqual([
        [method, methods[method]],
      ]);
    });

    it.each(['won', 'cas_lost', 'shortfall', 'held'] as const)(
      'counts each %s statement the reserve reports under its strategy',
      async (outcome) => {
        const reserveConditional = vi.fn<StockRepositoryPort['reserveConditional']>((_tx, _order, _lines, options) => {
          options.onStatement?.(outcome);
          return Promise.resolve([]);
        });
        const { service, metrics } = build({ reserveConditional }, 'conditional');

        await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

        expect(metrics.recordStockReserveStatement).toHaveBeenCalledExactlyOnceWith('conditional', outcome);
      },
    );

    it.each([
      ['a reserve that holds', () => Promise.resolve([])],
      ['a shortfall', () => Promise.reject(new InsufficientStockError(LINES[0].variantId, 2, 1))],
    ])('times the reserve and the whole transaction for %s', async (_case, reserveOptimistic) => {
      const { service, metrics } = build({ reserveOptimistic }, 'optimistic');

      await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

      expect(metrics.observeStockReserveDuration).toHaveBeenCalledExactlyOnceWith('optimistic', expect.any(Number));
      expect(metrics.observeTryTransaction).toHaveBeenCalledExactlyOnceWith('optimistic', expect.any(Number));
    });

    it('times the transaction of a repeated Try, which reserves nothing', async () => {
      const { service, metrics } = build({
        insertHeader: () => Promise.resolve(false),
        findHeaderForUpdate: () => header('HELD'),
      });

      await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

      expect(metrics.observeStockReserveDuration).not.toHaveBeenCalled();
      expect(metrics.observeTryTransaction).toHaveBeenCalledExactlyOnceWith('pessimistic', expect.any(Number));
    });

    it('times no transaction that failed before its first statement', async () => {
      const { service, metrics } = build({ transaction: () => Promise.reject(new Error('pool exhausted')) });

      await expect(service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).rejects.toThrow(
        'pool exhausted',
      );

      expect(metrics.observeTryTransaction).not.toHaveBeenCalled();
    });

    it.each([
      [new InsufficientStockError(LINES[0].variantId, 2, 1), 'OUT_OF_STOCK', 'out_of_stock'],
      [new ReservationConflictError(LINES[0].variantId), 'CONTENDED', 'contended'],
    ] as const)('answers %s as %s', async (error, outcome, label) => {
      const { service, metrics } = build({ reservePessimistic: () => Promise.reject(error) });

      await expect(service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).resolves.toBe(outcome);
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'try', label);
    });

    it('logs the shortfall with SKU and quantities only', async () => {
      const { service, warn } = build({
        reservePessimistic: () => Promise.reject(new InsufficientStockError(LINES[0].variantId, 2, 1)),
      });

      await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

      expect(warn).toHaveBeenCalledWith(
        { orderId: ORDER, variantId: LINES[0].variantId, requested: 2, available: 1 },
        expect.any(String),
      );
    });

    it('throws DB and id-service faults, counting them as errors', async () => {
      const db = build({ reservePessimistic: () => Promise.reject(new Error('connection terminated')) });
      const ids = build();
      ids.mint.mockRejectedValue(new Error('id service unavailable'));

      await expect(db.service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).rejects.toThrow(
        'connection terminated',
      );
      await expect(
        ids.service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL }),
      ).rejects.toBeInstanceOf(IdMintUnavailableError);
      expect(db.metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'try', 'error');
      expect(ids.metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'try', 'error');
    });

    it('mints before the transaction opens, never inside it', async () => {
      const calls: string[] = [];
      const { service, mint, transaction } = build({
        insertHeader: () => {
          calls.push('insertHeader');
          return Promise.resolve(true);
        },
      });
      mint.mockImplementation(() => {
        calls.push('mint');
        return Promise.resolve(IDS);
      });
      transaction.mockImplementation((work) => {
        calls.push('transaction');
        return work(FAKE_TX);
      });

      await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

      expect(calls).toEqual(['mint', 'transaction', 'insertHeader']);
      expect(mint).toHaveBeenCalledWith(LINES.length);
    });

    it('keeps the id-service failure as the cause of the mint error', async () => {
      const { service, mint } = build();
      const cause = new Error('id service unavailable');
      mint.mockRejectedValue(cause);

      const error = await service
        .tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })
        .catch((e: unknown) => e);

      expect((error as IdMintUnavailableError).cause).toBe(cause);
    });

    // A slow id-service is not lock contention: the lock budget starts once the ids are in hand.
    it('starts the lock budget after the mint, not before', async () => {
      const { service, mint, transaction } = build();
      mint.mockImplementation(() => {
        vi.advanceTimersByTime(1_500);
        return Promise.resolve(IDS);
      });

      await service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL });

      expect(transaction).toHaveBeenCalledWith(expect.any(Function), { deadline: NOW.getTime() + 1_500 + BUDGET_MS });
    });

    it('writes nothing when the transaction only starts after the deadline', async () => {
      const insertHeader = vi.fn();
      const { service, transaction, metrics } = build({ insertHeader });
      transaction.mockImplementation((work, options) => {
        vi.setSystemTime(options!.deadline!);
        return work(FAKE_TX);
      });

      // Spent waiting for a pooled connection, not on a lock: the caller must read it as a fault.
      await expect(service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).rejects.toBeInstanceOf(
        ReservationDeadlineError,
      );
      expect(insertHeader).not.toHaveBeenCalled();
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'try', 'error');
    });

    it('answers a repeated Try on a HELD header without reserving again', async () => {
      const reservePessimistic = vi.fn();
      const { service } = build({
        insertHeader: () => Promise.resolve(false),
        findHeaderForUpdate: () => header('HELD'),
        reservePessimistic,
      });

      await expect(service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).resolves.toBe(
        'RESERVED',
      );
      expect(reservePessimistic).not.toHaveBeenCalled();
    });

    it.each(['RELEASED', 'FENCED', 'COMMITTED'] as const)('refuses a Try on a %s header', async (status) => {
      const reservePessimistic = vi.fn();
      const { service, metrics } = build({
        insertHeader: () => Promise.resolve(false),
        findHeaderForUpdate: () => header(status),
        reservePessimistic,
      });

      await expect(service.tryReserve({ orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL })).resolves.toBe(
        'CONFLICT',
      );
      expect(reservePessimistic).not.toHaveBeenCalled();
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'try', 'conflict');
    });
  });

  describe('commit, release and restock', () => {
    it.each([
      ['commit', 'HELD', 'commitReservations', 'COMMITTED'],
      ['release', 'HELD', 'releaseReservations', 'RELEASED'],
      ['restock', 'COMMITTED', 'restockReservations', 'RESTOCKED'],
    ] as const)('%s moves the lines and the header off %s', async (op, from, linesMethod, next) => {
      const moveLines = vi.fn().mockResolvedValue({ applied: true, alreadyResolved: false, count: 2, levels: [] });
      const setHeaderStatus = vi.fn().mockResolvedValue(undefined);
      const { service, metrics } = build({
        findHeaderForUpdate: () => header(from),
        [linesMethod]: moveLines,
        setHeaderStatus,
      });

      await expect(service[op](ORDER)).resolves.toBe('APPLIED');

      expect(moveLines).toHaveBeenCalledWith(FAKE_TX, ORDER);
      expect(setHeaderStatus).toHaveBeenCalledWith(FAKE_TX, ORDER, next);
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', op, 'applied');
    });

    it.each([
      ['commit', 'COMMITTED', 'IDEMPOTENT'],
      ['commit', 'RELEASED', 'CONFLICT'],
      ['release', 'FENCED', 'IDEMPOTENT'],
      ['release', 'COMMITTED', 'CONFLICT'],
      ['restock', 'RESTOCKED', 'IDEMPOTENT'],
      ['restock', 'HELD', 'CONFLICT'],
    ] as const)('%s on %s answers %s and writes nothing', async (op, status, outcome) => {
      const setHeaderStatus = vi.fn();
      const { service, stockRepo } = build({ findHeaderForUpdate: () => header(status), setHeaderStatus });
      const moves = (['commitReservations', 'releaseReservations', 'restockReservations'] as const).map((method) =>
        vi.spyOn(stockRepo, method),
      );

      await expect(service[op](ORDER)).resolves.toBe(outcome);

      expect(setHeaderStatus).not.toHaveBeenCalled();
      for (const move of moves) expect(move).not.toHaveBeenCalled();
    });

    it.each(['commit', 'release', 'restock'] as const)('%s runs under a deadline of now + budget', async (op) => {
      const { service, transaction } = build({ findHeaderForUpdate: () => header('HELD') });

      await service[op](ORDER);

      expect(transaction).toHaveBeenCalledWith(expect.any(Function), { deadline: NOW.getTime() + BUDGET_MS });
    });

    it('fences an order that has no header yet', async () => {
      const insertFencedHeader = vi.fn().mockResolvedValue(true);
      const { service, metrics } = build({ insertFencedHeader });

      await expect(service.release(ORDER)).resolves.toBe('APPLIED');

      expect(insertFencedHeader).toHaveBeenCalledWith(FAKE_TX, ORDER);
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'release', 'applied');
    });

    // The FENCED insert waited on a Try's uncommitted header and lost once that Try committed.
    it('releases what a racing Try reserved when the fence insert loses', async () => {
      const findHeaderForUpdate = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ status: 'HELD', holdUntil: HOLD_UNTIL });
      const releaseReservations = vi
        .fn()
        .mockResolvedValue({ applied: true, alreadyResolved: false, count: 1, levels: [] });
      const setHeaderStatus = vi.fn().mockResolvedValue(undefined);
      const { service } = build({
        findHeaderForUpdate,
        insertFencedHeader: () => Promise.resolve(false),
        releaseReservations,
        setHeaderStatus,
      });

      await expect(service.release(ORDER)).resolves.toBe('APPLIED');

      expect(findHeaderForUpdate).toHaveBeenCalledTimes(2);
      expect(releaseReservations).toHaveBeenCalledWith(FAKE_TX, ORDER);
      expect(setHeaderStatus).toHaveBeenCalledWith(FAKE_TX, ORDER, 'RELEASED');
    });

    it.each(['commit', 'restock'] as const)('%s on an order with no header is a conflict', async (op) => {
      const insertFencedHeader = vi.fn();
      const { service } = build({ insertFencedHeader });

      await expect(service[op](ORDER)).resolves.toBe('CONFLICT');
      expect(insertFencedHeader).not.toHaveBeenCalled();
    });

    // A timed-out release has not happened; reporting it as APPLIED would let the saga stop compensating.
    it('throws a timed-out release instead of reporting it applied', async () => {
      const { service, metrics } = build({
        findHeaderForUpdate: () => Promise.reject(new ReservationTimeoutError()),
      });

      await expect(service.release(ORDER)).rejects.toBeInstanceOf(ReservationTimeoutError);
      expect(metrics.recordTccBranch).toHaveBeenCalledWith('inventory', 'release', 'error');
    });
  });

  describe('the stock gate', () => {
    const LEVELS = [{ variantId: LINES[0].variantId, available: 3, version: 8 }];
    const attempt = { orderId: ORDER, lines: LINES, holdUntil: HOLD_UNTIL };

    it('hears of a Try only after its transaction, with the levels it left', async () => {
      const calls: string[] = [];
      const { service, transaction, settle } = build({ reservePessimistic: () => Promise.resolve(LEVELS) });
      transaction.mockImplementation(async (work) => {
        const result = await work(FAKE_TX);
        calls.push('committed');
        return result;
      });
      settle.mockImplementation(() => {
        calls.push('settled');
        return Promise.resolve();
      });

      await service.tryReserve(attempt);

      expect(calls).toEqual(['committed', 'settled']);
      expect(settle).toHaveBeenCalledExactlyOnceWith(LEVELS, ORDER);
    });

    it('frees the place of a repeated Try, which moved no stock', async () => {
      const { service, settle } = build({
        insertHeader: () => Promise.resolve(false),
        findHeaderForUpdate: () => header('HELD'),
      });

      await service.tryReserve(attempt);

      expect(settle).toHaveBeenCalledExactlyOnceWith([], ORDER);
    });

    // The levels are read inside a transaction that then rolled back.
    it('hears nothing of a Try that held nothing', async () => {
      const refused = build({ reservePessimistic: () => Promise.reject(new InsufficientStockError('1', 2, 1)) });
      const failed = build({ reservePessimistic: () => Promise.reject(new Error('connection terminated')) });

      await refused.service.tryReserve(attempt);
      await failed.service.tryReserve(attempt).catch(() => undefined);

      expect(refused.settle).not.toHaveBeenCalled();
      expect(failed.settle).not.toHaveBeenCalled();
    });

    it('hears the levels a command left', async () => {
      const { service, settle } = build({
        findHeaderForUpdate: () => header('HELD'),
        releaseReservations: () => Promise.resolve({ applied: true, alreadyResolved: false, count: 1, levels: LEVELS }),
      });

      await service.release(ORDER);

      expect(settle).toHaveBeenCalledExactlyOnceWith(LEVELS);
    });
  });

  describe('statusOf', () => {
    it('answers every id asked for, null where there is no header', async () => {
      const findHeaderStatuses = vi.fn().mockResolvedValue(new Map([['1', 'HELD']]));
      const { service, transaction, metrics } = build({ findHeaderStatuses });

      const statuses = await service.statusOf(['1', '2']);

      expect([...statuses]).toEqual([
        ['1', 'HELD'],
        ['2', null],
      ]);
      expect(findHeaderStatuses).toHaveBeenCalledWith(['1', '2']);
      expect(transaction).not.toHaveBeenCalled();
      expect(metrics.recordTccBranch).not.toHaveBeenCalled();
    });

    it('answers an empty batch without reading', async () => {
      const findHeaderStatuses = vi.fn();
      const { service } = build({ findHeaderStatuses });

      expect((await service.statusOf([])).size).toBe(0);
      expect(findHeaderStatuses).not.toHaveBeenCalled();
    });

    it('throws a failed read', async () => {
      const { service } = build({ findHeaderStatuses: () => Promise.reject(new Error('connection terminated')) });

      await expect(service.statusOf(['1'])).rejects.toThrow('connection terminated');
    });
  });
});
