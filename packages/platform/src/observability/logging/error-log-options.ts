import { type LoggerOptions, stdSerializers } from 'pino';
import { withoutQueryValues, withoutQueryValuesInError } from './query-error-scrubber';

/** pino's own serializer, over an error that no longer carries the values of a failed query. */
export function serializeError(error: unknown): unknown {
  // Inside a request pino-http has run the standard serializer already and left the error on `raw`.
  const raw = (error as { raw?: unknown } | null | undefined)?.raw;
  const serialized = stdSerializers.err(withoutQueryValuesInError(raw instanceof Error ? raw : (error as Error)));
  // pino folds a cause's message in and drops its fields, and the SQLSTATE is what tells failures apart.
  if (typeof serialized?.query === 'string') serialized.code ??= sqlStateOf(serialized.raw);
  return serialized;
}

const sqlStateOf = ({ cause }: Error): unknown => (cause as { code?: unknown } | undefined)?.code;

type LogMethod = NonNullable<NonNullable<LoggerOptions['hooks']>['logMethod']>;

/** The line's own text: pino fills a missing one with the error's message, past the serializer. */
export const scrubLogText: LogMethod = function scrubLogText(args, method) {
  const fields: unknown = args[0];
  const error = fields instanceof Error ? fields : (fields as { err?: unknown } | null | undefined)?.err;
  const complete: unknown[] = args.length === 1 && error instanceof Error ? [fields, error.message] : args;
  const scrubbed = complete.map((arg) => (typeof arg === 'string' ? withoutQueryValues(arg) : arg));
  method.apply(this, scrubbed as typeof args);
};
