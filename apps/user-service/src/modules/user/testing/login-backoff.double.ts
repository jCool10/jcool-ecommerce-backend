import type { LoginAdmission, LoginAttempt, LoginBackoffPort } from '../application/ports';

/** Answers `admission` and records what it was told, in order. */
export class FakeLoginBackoff implements LoginBackoffPort {
  admission: LoginAdmission = { allowed: true, counted: true };
  readonly calls: Array<[method: string, attempt: LoginAttempt | string]> = [];

  admit(attempt: LoginAttempt): Promise<LoginAdmission> {
    this.calls.push(['admit', attempt]);
    return Promise.resolve(this.admission);
  }

  refund(email: string): Promise<void> {
    this.calls.push(['refund', email]);
    return Promise.resolve();
  }

  succeeded(attempt: LoginAttempt): Promise<void> {
    this.calls.push(['succeeded', attempt]);
    return Promise.resolve();
  }

  passwordReplaced(attempt: LoginAttempt): Promise<void> {
    this.calls.push(['passwordReplaced', attempt]);
    return Promise.resolve();
  }
}
