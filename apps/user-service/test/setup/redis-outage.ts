import type { INestApplication } from '@nestjs/common';
import { redisOf } from './harness';
import { waitForRedisReady } from './redis-ready';

/** ioredis may already be re-establishing the socket, and a blind `connect()` would then reject. */
export async function withRedisDown(app: INestApplication, run: () => Promise<void>): Promise<void> {
  const client = redisOf(app);
  client.disconnect();
  try {
    await run();
  } finally {
    if (client.status === 'end' || client.status === 'close') {
      await client.connect();
    }
    await waitForRedisReady(client);
  }
}
