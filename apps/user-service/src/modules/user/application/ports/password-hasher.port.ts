import { ServiceUnavailableException } from '@nestjs/common';

export const PASSWORD_HASHER = Symbol('PASSWORD_HASHER');

/** Both methods reject with `PasswordHasherBusyError` when too many hashes are already waiting. */
export interface PasswordHasherPort {
  /** Returns a self-describing digest: salt and params are embedded, nothing else needs storing. */
  hash(plain: string): Promise<string>;

  /** A malformed hash is a `false`, never an error. */
  verify(hash: string, plain: string): Promise<boolean>;
}

/** Says nothing about the password: it was never checked. */
export class PasswordHasherBusyError extends ServiceUnavailableException {
  constructor() {
    super('Too many password hashes are waiting');
  }
}
