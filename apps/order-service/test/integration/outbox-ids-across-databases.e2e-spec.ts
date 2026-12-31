import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DrizzleOutboxWriter, InboxStore } from '@jcool/messaging';
import { UuidV7Generator } from '@jcool/platform/identity';
import { testId } from '@jcool/testing/entity-ids';
import * as schema from '../../src/database/schema';
import { ORDER_EVENT_ROUTES } from '../../src/shared/messaging/order-events.routes';
import { currentWorkerId, TEMPLATE_DATABASE, withDatabase } from '../setup/worker-resources';

const EVENTS_PER_DATABASE = 500;
const CONSUMER = 'both-producers';
const [ORDER_DATABASE, PAYMENT_DATABASE] = ['order', 'payment'].map((name) => `ids_${name}_w${currentWorkerId()}`);

/**
 * The order-service's inbox takes events of its own outbox and of the payment-service's, and tells them
 * apart by outbox id alone: a shared id would drop the second event as a redelivery.
 */
describe('Outbox ids of two databases in one inbox (integration, real Postgres)', () => {
  let admin: Pool;
  let pools: Pool[] = [];

  beforeAll(async () => {
    admin = new Pool({ connectionString: inject('PG_BASE_URL'), max: 1 });
    for (const database of [ORDER_DATABASE, PAYMENT_DATABASE]) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
      await admin.query(`CREATE DATABASE "${database}" TEMPLATE "${TEMPLATE_DATABASE}"`);
      pools.push(new Pool({ connectionString: withDatabase(inject('PG_BASE_URL'), database), max: 4 }));
    }
  });

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    pools = [];
    for (const database of [ORDER_DATABASE, PAYMENT_DATABASE]) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
    }
    await admin.end();
  });

  it('claims every event once and takes none for a redelivery', async () => {
    const written = await Promise.all(
      pools.map(async (pool) => {
        const writer = new DrizzleOutboxWriter(new UuidV7Generator(), { routes: ORDER_EVENT_ROUTES });
        const db = drizzle(pool, { schema });
        for (let i = 0; i < EVENTS_PER_DATABASE; i++) {
          const orderId = testId();
          await db.transaction((tx) =>
            writer.append(tx, {
              aggregateType: 'Order',
              aggregateId: orderId,
              eventType: 'order.placed',
              payload: { orderId },
            }),
          );
        }
        return (await pool.query<{ id: string }>('SELECT id FROM outbox')).rows.map(({ id }) => id);
      }),
    );
    const messageIds = written.flat();
    expect(messageIds).toHaveLength(2 * EVENTS_PER_DATABASE);

    const inbox = new InboxStore(new UuidV7Generator());
    const db = drizzle(pools[0], { schema });
    const claim = (messageId: string) =>
      db.transaction((tx) => inbox.claim(tx, { consumer: CONSUMER, messageId, eventType: 'order.placed' }));

    const claimed: boolean[] = [];
    for (const messageId of messageIds) claimed.push(await claim(messageId));

    expect(claimed.filter(Boolean)).toHaveLength(messageIds.length);
    expect(await claim(messageIds[0])).toBe(false);
  });
});
