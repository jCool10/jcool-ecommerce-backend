import type { TokenDenylistPort } from '../application/ports';

/** Records what it was told to block; `failSession` makes the next session writes fail. */
export class RecordingTokenDenylist implements TokenDenylistPort {
  readonly tokens = new Map<string, Date>();
  readonly sessions = new Map<string, Date>();
  failSessions = false;

  constructor(readonly log: string[] = []) {}

  isDenylisted(): Promise<boolean> {
    return Promise.resolve(false);
  }

  denylist(jti: string, expiresAt: Date): Promise<void> {
    this.tokens.set(jti, expiresAt);
    return Promise.resolve();
  }

  denylistSession(sid: string, expiresAt: Date): Promise<void> {
    this.log.push('denylistSession');
    if (this.failSessions) return Promise.reject(new Error('Connection is closed.'));
    this.sessions.set(sid, expiresAt);
    return Promise.resolve();
  }
}
