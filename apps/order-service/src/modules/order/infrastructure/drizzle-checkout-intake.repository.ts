import { Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, gt, inArray, isNotNull, lt, lte, sql } from 'drizzle-orm';
import { OUTBOX_WRITER, type OutboxWriterPort } from '@jcool/messaging/outbox-port';
import { DRIZZLE, type DrizzleDB, type DrizzleTx } from '../../../database';
import { toCheckoutRequestedOutboxRecord } from '../application/checkout-intake-outbox.mapper';
import type {
  AcceptIntakeResult,
  CheckoutIntakeRepositoryPort,
  IntakeSettlement,
  NewCheckoutIntake,
  RequestKeyTarget,
} from '../application/ports/checkout-intake-repository.port';
import { OPEN_INTAKE_STATUSES, type CheckoutIntake } from '../domain/checkout-intake';
import { refusalOf, type IntakeLimits, type IntakeOccupancy } from '../domain/checkout-intake-limits';
import type { Order } from '../domain/order.entity';
import { OrderStatus } from '../domain/order-status';
import { checkoutsInFlight, insertReservingOrder, lockUserCheckouts } from './reserving-order.sql';
import { checkoutIntakes, orderRequestKeys } from './schema/checkout-intake.schema';
import { orders } from './schema/order.schema';

// What the domain reads. The client network is not part of it: it is an address, and only counted.
const INTAKE = {
  id: checkoutIntakes.id,
  userId: checkoutIntakes.userId,
  idempotencyKey: checkoutIntakes.idempotencyKey,
  status: checkoutIntakes.status,
  code: checkoutIntakes.code,
  orderId: checkoutIntakes.orderId,
  currency: checkoutIntakes.currency,
  lines: checkoutIntakes.lines,
  createdAt: checkoutIntakes.createdAt,
  expiresAt: checkoutIntakes.expiresAt,
  leaseUntil: checkoutIntakes.leaseUntil,
};

const queued = eq(checkoutIntakes.status, 'QUEUED');
const open = inArray(checkoutIntakes.status, [...OPEN_INTAKE_STATUSES]);

@Injectable()
export class DrizzleCheckoutIntakeRepository implements CheckoutIntakeRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(OUTBOX_WRITER) private readonly outboxWriter: OutboxWriterPort,
  ) {}

  findByKey(userId: string, idempotencyKey: string): Promise<RequestKeyTarget | null> {
    return this.targetOf(userId, idempotencyKey, this.db);
  }

  async find(id: string): Promise<CheckoutIntake | null> {
    const [row] = await this.db.select(INTAKE).from(checkoutIntakes).where(eq(checkoutIntakes.id, id));
    return row ?? null;
  }

  async findForUser(id: string, userId: string): Promise<CheckoutIntake | null> {
    const [row] = await this.db
      .select(INTAKE)
      .from(checkoutIntakes)
      .where(and(eq(checkoutIntakes.id, id), eq(checkoutIntakes.userId, userId)));
    return row ?? null;
  }

  async occupancy(
    userId: string,
    clientNetwork: string | null,
    db: DrizzleDB | DrizzleTx = this.db,
  ): Promise<IntakeOccupancy> {
    // One statement: in a burst every buyer asks this, most of them only to be refused.
    const { rows } = await db.execute<Record<keyof IntakeOccupancy, number>>(sql`
      select
        (select count(*) from ${checkoutIntakes} where ${queued})::int as "queued",
        (select count(*) from ${checkoutIntakes} where ${and(open, eq(checkoutIntakes.clientNetwork, clientNetwork ?? ''))})::int as "ofNetwork",
        ${checkoutsInFlight(userId)} as "ofUser"`);
    return rows[0];
  }

  async countAhead({ id, createdAt }: CheckoutIntake): Promise<number> {
    const [{ value }] = await this.db
      .select({ value: count() })
      .from(checkoutIntakes)
      .where(and(queued, sql`(${checkoutIntakes.createdAt}, ${checkoutIntakes.id}) < (${createdAt}, ${id}::uuid)`));
    return value;
  }

  async hasQueued(): Promise<boolean> {
    const rows = await this.db
      .select({ id: checkoutIntakes.id })
      .from(checkoutIntakes)
      .where(and(queued, gt(checkoutIntakes.expiresAt, new Date())))
      .limit(1);
    return rows.length > 0;
  }

  async countQueuedBefore(acceptedBefore: Date): Promise<number> {
    const [{ value }] = await this.db
      .select({ value: count() })
      .from(checkoutIntakes)
      .where(and(queued, lt(checkoutIntakes.createdAt, acceptedBefore)));
    return value;
  }

  accept(intake: NewCheckoutIntake, clientNetwork: string | null, limits: IntakeLimits): Promise<AcceptIntakeResult> {
    const { userId, idempotencyKey } = intake;
    return this.db.transaction(async (tx): Promise<AcceptIntakeResult> => {
      await lockUserCheckouts(userId, tx);
      const target = await this.targetOf(userId, idempotencyKey, tx);
      if (target) return { kind: 'key-taken', target };

      // Always after the user's lock, and nothing takes the two the other way round.
      if (clientNetwork !== null && limits.perNetwork > 0) {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`checkout-network:${clientNetwork}`}::text, 0))`,
        );
      }
      const occupancy = await this.occupancy(userId, clientNetwork, tx);
      const reason = refusalOf(occupancy, limits);
      if (reason) return { kind: 'refused', reason, occupancy };

      const [row] = await tx
        .insert(checkoutIntakes)
        .values({ ...intake, clientNetwork })
        .returning(INTAKE);
      await tx.insert(orderRequestKeys).values({ userId, idempotencyKey, intakeId: intake.id });
      await this.outboxWriter.append(tx, toCheckoutRequestedOutboxRecord(row));
      return { kind: 'accepted', intake: row, ahead: occupancy.queued };
    });
  }

  async claimNext(now: Date, leaseUntil: Date): Promise<CheckoutIntake | null> {
    // Skipping what others are taking this moment, so each worker leaves with a checkout of its own.
    const next = this.db
      .select({ id: checkoutIntakes.id })
      .from(checkoutIntakes)
      .where(and(queued, gt(checkoutIntakes.expiresAt, now)))
      .orderBy(asc(checkoutIntakes.createdAt), asc(checkoutIntakes.id))
      .limit(1)
      .for('update', { skipLocked: true });
    const [claimed] = await this.db
      .update(checkoutIntakes)
      .set({ status: 'PROCESSING', leaseUntil })
      .where(eq(checkoutIntakes.id, next))
      .returning(INTAKE);
    return claimed ?? null;
  }

  async reclaim(id: string, now: Date, leaseUntil: Date): Promise<CheckoutIntake | null> {
    const [claimed] = await this.db
      .update(checkoutIntakes)
      .set({ leaseUntil })
      .where(
        and(eq(checkoutIntakes.id, id), eq(checkoutIntakes.status, 'PROCESSING'), lte(checkoutIntakes.leaseUntil, now)),
      )
      .returning(INTAKE);
    return claimed ?? null;
  }

  createOrder(intake: CheckoutIntake, order: Order, itemIds: string[]): Promise<Order | null> {
    const { id, orderId, idempotencyKey } = intake;
    return this.db.transaction(async (tx) => {
      const locked = await this.lock(id, tx);
      if (locked?.status !== 'PROCESSING' || locked.orderId !== orderId) return null;
      if ((await statusOfOrder(orderId, tx)) !== null) return null;
      return insertReservingOrder(order, { ids: [orderId, ...itemIds], idempotencyKey }, tx);
    });
  }

  settle(id: string, orderId: string, { status, code }: IntakeSettlement): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // `createOrder` takes this lock too, so an order is either seen below or never written.
      const locked = await this.lock(id, tx);
      if (!locked || locked.orderId !== orderId || (locked.status !== 'QUEUED' && locked.status !== 'PROCESSING')) {
        return false;
      }
      if (status !== 'PLACED') {
        const written = await statusOfOrder(orderId, tx);
        if (written !== null && written !== OrderStatus.REJECTED) return false;
      }
      await tx
        .update(checkoutIntakes)
        .set({ status, code, settledAt: new Date(), leaseUntil: null, clientNetwork: null })
        .where(eq(checkoutIntakes.id, id));
      return true;
    });
  }

  requeue({ id, orderId }: CheckoutIntake, nextOrderId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [requeued] = await tx
        .update(checkoutIntakes)
        .set({ status: 'QUEUED', orderId: nextOrderId, leaseUntil: null })
        .where(
          and(
            eq(checkoutIntakes.id, id),
            eq(checkoutIntakes.status, 'PROCESSING'),
            eq(checkoutIntakes.orderId, orderId),
            // REJECTED is final, so unlike in `settle` no lock is needed to trust this.
            sql`exists (select 1 from ${orders} where ${orders.id} = ${orderId} and ${orders.status} = 'REJECTED')`,
          ),
        )
        .returning(INTAKE);
      if (!requeued) return false;
      // The message that led here is spent, or belonged to a worker that is gone.
      await this.outboxWriter.append(tx, toCheckoutRequestedOutboxRecord(requeued));
      return true;
    });
  }

  async release(id: string, orderId: string): Promise<void> {
    await this.db
      .update(checkoutIntakes)
      .set({ leaseUntil: new Date() })
      .where(
        and(eq(checkoutIntakes.id, id), eq(checkoutIntakes.status, 'PROCESSING'), eq(checkoutIntakes.orderId, orderId)),
      );
  }

  async findLapsed(now: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .select({ id: checkoutIntakes.id })
      .from(checkoutIntakes)
      .where(and(eq(checkoutIntakes.status, 'PROCESSING'), lte(checkoutIntakes.leaseUntil, now)))
      .orderBy(asc(checkoutIntakes.leaseUntil))
      .limit(limit);
    return rows.map(({ id }) => id);
  }

  findOverdue(now: Date, limit: number): Promise<CheckoutIntake[]> {
    return this.db
      .select(INTAKE)
      .from(checkoutIntakes)
      .where(and(queued, lte(checkoutIntakes.expiresAt, now)))
      .orderBy(asc(checkoutIntakes.createdAt))
      .limit(limit);
  }

  async deleteSettledBefore(cutoff: Date, limit: number): Promise<number> {
    const doomed = this.db
      .select({ id: checkoutIntakes.id })
      .from(checkoutIntakes)
      .where(and(isNotNull(checkoutIntakes.settledAt), lt(checkoutIntakes.settledAt, cutoff)))
      .limit(limit);
    const deleted = await this.db
      .delete(checkoutIntakes)
      .where(inArray(checkoutIntakes.id, doomed))
      .returning({ id: checkoutIntakes.id });
    return deleted.length;
  }

  async deleteOrderKeysBefore(cutoff: Date, limit: number): Promise<number> {
    const { rowCount } = await this.db.execute(sql`
      delete from ${orderRequestKeys} where ctid = any(array(
        select ctid from ${orderRequestKeys}
        where ${orderRequestKeys.orderId} is not null and ${orderRequestKeys.createdAt} < ${cutoff}
        limit ${limit}
      ))`);
    return rowCount ?? 0;
  }

  private async targetOf(
    userId: string,
    idempotencyKey: string,
    db: DrizzleDB | DrizzleTx,
  ): Promise<RequestKeyTarget | null> {
    const [{ intake, orderId }] = await db
      .select({ intake: INTAKE, orderId: orders.id })
      .from(sql`(select 1) as one`)
      .leftJoin(
        orderRequestKeys,
        and(eq(orderRequestKeys.userId, userId), eq(orderRequestKeys.idempotencyKey, idempotencyKey)),
      )
      .leftJoin(checkoutIntakes, eq(checkoutIntakes.id, orderRequestKeys.intakeId))
      // By the order's own copy of the key, which outlives the row here and is there for an order written by a
      // process that does not write these rows yet. An order of a queued checkout carries the key as well.
      .leftJoin(orders, and(eq(orders.userId, userId), eq(orders.idempotencyKey, idempotencyKey)));
    if (intake) return { kind: 'queued', intake };
    return orderId === null ? null : { kind: 'order', orderId };
  }

  private async lock(
    id: string,
    tx: DrizzleTx,
  ): Promise<{ status: CheckoutIntake['status']; orderId: string } | undefined> {
    const [row] = await tx
      .select({ status: checkoutIntakes.status, orderId: checkoutIntakes.orderId })
      .from(checkoutIntakes)
      .where(eq(checkoutIntakes.id, id))
      .for('update');
    return row;
  }
}

async function statusOfOrder(orderId: string, tx: DrizzleTx): Promise<OrderStatus | null> {
  const [row] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId));
  return row?.status ?? null;
}
