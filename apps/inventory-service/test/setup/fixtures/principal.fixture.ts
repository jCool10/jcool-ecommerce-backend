import type { INestApplication } from '@nestjs/common';
import { SESSION_EPOCH_KEY_PREFIX } from '@jcool/auth-verifier';
import type { Role } from '@jcool/platform/rbac';
import { RedisService } from '@jcool/platform/redis';
import { testId } from '@jcool/testing/entity-ids';
import { type StubUser, userServiceStub } from '../user-service-stub';

export interface TestPrincipal {
  user: StubUser;
  accessToken: string;
}

/** An ES256 token from the stub's key, an epoch in Redis, and an entry in the stub's directory. */
export async function createTestPrincipal(app: INestApplication, role: Role = 'CUSTOMER'): Promise<TestPrincipal> {
  const user: StubUser = { id: testId(), role };
  const stub = await userServiceStub();
  stub.register(user);
  await app
    .get(RedisService)
    .getClient()
    .set(SESSION_EPOCH_KEY_PREFIX + user.id, '0');
  return { user, accessToken: await stub.sign(user) };
}

export function createTestAdminPrincipal(app: INestApplication): Promise<TestPrincipal> {
  return createTestPrincipal(app, 'ADMIN');
}
