import { PasswordHasherBusyError, type PasswordHasherPort } from '../application/ports';

/** Stores `hashed:<plain>`, so verify is an equality check. Counts calls for the timing-parity specs. */
export class PlainPasswordHasher implements PasswordHasherPort {
  hashCalls = 0;
  verifyCalls = 0;
  busy = false;

  hash(plain: string): Promise<string> {
    if (this.busy) return Promise.reject(new PasswordHasherBusyError());
    this.hashCalls++;
    return Promise.resolve(`hashed:${plain}`);
  }

  verify(digest: string, plain: string): Promise<boolean> {
    if (this.busy) return Promise.reject(new PasswordHasherBusyError());
    this.verifyCalls++;
    return Promise.resolve(digest === `hashed:${plain}`);
  }
}
