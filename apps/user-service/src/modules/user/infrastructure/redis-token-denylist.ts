import { Injectable } from '@nestjs/common';
import { SESSION_DENYLIST_KEY_PREFIX, TOKEN_DENYLIST_KEY_PREFIX } from '@jcool/auth-verifier';
import { RedisTokenDenylistReader } from '@jcool/auth-verifier/session-state';
import { RedisService } from '@jcool/platform/redis';
import type { TokenDenylistPort } from '../application/ports';

// One key per denylisted token or session, with a PX TTL equal to the life left in what it blocks, so
// the denylist self-trims and never outgrows the live-token set.
@Injectable()
export class RedisTokenDenylist extends RedisTokenDenylistReader implements TokenDenylistPort {
  constructor(private readonly redisService: RedisService) {
    super(redisService);
  }

  denylist(jti: string, expiresAt: Date): Promise<void> {
    return this.block(TOKEN_DENYLIST_KEY_PREFIX + jti, expiresAt);
  }

  denylistSession(sid: string, expiresAt: Date): Promise<void> {
    return this.block(SESSION_DENYLIST_KEY_PREFIX + sid, expiresAt);
  }

  private async block(key: string, expiresAt: Date): Promise<void> {
    const ttlMs = expiresAt.getTime() - Date.now();
    if (ttlMs <= 0) {
      return;
    }
    await this.redisService.getClient().set(key, '1', 'PX', ttlMs);
  }
}
