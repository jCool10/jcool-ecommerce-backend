import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { RedisContainer } from '@testcontainers/redis';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SnowflakeGenerator } from '@jcool/id-generator';
import { IdServiceHttpAdapter } from '@jcool/platform/identity';
import { ID_GENERATOR } from '../../src/modules/user/application/ports/id-generator.port';
import { REDIS_IMAGE } from '../setup/global-setup';
import { resetDatabase } from '../setup/reset-database';
import { createTestApp } from '../setup/test-app.factory';
import { workerDatabaseUrl, workerRedisUrl } from '../setup/worker-resources';

async function listen(server: Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

const closeServer = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

// The production module graph, booted as shipped: each case is a property of startup itself.
describe('Boot checks (integration)', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: workerDatabaseUrl() });
  });

  afterAll(async () => {
    await resetDatabase(pool);
    await pool.end();
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  // A local generator would mint on a node id the id service's fleet already holds.
  it('builds no in-process id generator: every id comes from the id service', async () => {
    const app = await createTestApp({}, [], { realIdService: true });
    try {
      expect(() => app.get(SnowflakeGenerator)).toThrow();
      expect(app.get(ID_GENERATOR)).toBeInstanceOf(IdServiceHttpAdapter);
    } finally {
      await app.close();
    }
  });

  it('refuses a Redis that runs without an append-only file', async () => {
    const volatile = await new RedisContainer(REDIS_IMAGE).start();
    try {
      await expect(createTestApp({ REDIS_URL: volatile.getConnectionUrl() })).rejects.toThrow(
        /Redis would lose state it holds: appendonly is off/,
      );
    } finally {
      await volatile.stop();
    }
  }, 120_000);

  it('boots while Redis is unreachable, and turns ready by itself once Redis is back', async () => {
    const redis = new URL(workerRedisUrl());
    const relay = createServer((client) => {
      const upstream = connect(Number(redis.port), redis.hostname);
      for (const socket of [client, upstream]) {
        socket.on('error', () => undefined);
        socket.on('close', () => {
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream).pipe(client);
    });
    // Holds the port only long enough to learn a free one; until the relay listens again, it refuses.
    const port = await listen(relay, 0);
    await closeServer(relay);

    const app = await createTestApp({ REDIS_URL: `redis://127.0.0.1:${port}${redis.pathname}` }, [], {
      redisUnreachable: true,
    });
    try {
      const ready = () => request(app.getHttpServer()).get('/health/ready');
      const whileDown = await ready();
      expect(whileDown.status).toBe(503);
      expect(whileDown.body.error).toHaveProperty('redis-durability');

      await listen(relay, port);

      await vi.waitFor(async () => expect((await ready()).status).toBe(200), { timeout: 20_000, interval: 250 });
    } finally {
      await app.close();
      await closeServer(relay);
    }
  }, 60_000);

  // With bootstrap off the pin is only compared, never written.
  it('writes no layout pin on an empty database while IDENTITY_PIN_BOOTSTRAP is off', async () => {
    const app = await createTestApp({ IDENTITY_PIN_BOOTSTRAP: 'false' });
    try {
      const { rows } = await pool.query(`SELECT 1 FROM identity_key_pin`);
      expect(rows).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
