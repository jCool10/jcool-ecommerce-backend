// No Nest import: the trace preloads load this before Nest is patched.

// Drizzle ends its message with every value it bound; `\\n` is the same text after JSON.stringify.
const BOUND_VALUES = /(?:\r?\n|\\n)params: [\s\S]*$/;

// Postgres quotes the input it could not read. Greedy, because the value may hold quotes of its own.
const UNREADABLE_VALUE = /(invalid input [^:"\n]{1,100}: |field value out of range: )"[\s\S]*"/;
const OUT_OF_RANGE_START = 'value "';
const OUT_OF_RANGE_END = '" is out of range';

const PG_VALUE_FIELDS = new Set(['detail', 'where']);

type Bag = Record<string, unknown>;

/** An error text without the values a query carried: the statement and the reason stay. */
export function withoutQueryValues(text: string): string {
  return withoutOutOfRangeValue(text.replace(BOUND_VALUES, '').replace(UNREADABLE_VALUE, '$1"[Redacted]"'));
}

// Searched, not matched: a pattern would rescan the text from every start, and clients choose some of it.
function withoutOutOfRangeValue(text: string): string {
  const start = text.indexOf(OUT_OF_RANGE_START) + OUT_OF_RANGE_START.length;
  const end = text.lastIndexOf(OUT_OF_RANGE_END);
  if (start < OUT_OF_RANGE_START.length || end < start) return text;
  return `${text.slice(0, start)}[Redacted]${text.slice(end)}`;
}

/** The exact message is replaced, never a pattern: a value may look like a stack frame. */
export function stackWithoutQueryValues(stack: string, message: string): string {
  return withoutQueryValues(message ? stack.replace(message, () => withoutQueryValues(message)) : stack);
}

/**
 * A copy of `error`, its causes and any error in its fields, without the values its queries carried.
 * A copy, because the code that caught it still reads the original to classify it.
 */
export function withoutQueryValuesInError<T>(error: T): T {
  return copyOf(error, new Map()) as T;
}

function copyOf(value: unknown, copies: Map<object, unknown>): unknown {
  if (typeof value === 'string') return withoutQueryValues(value);
  if (typeof value !== 'object' || value === null) return value;
  if (copies.has(value)) return copies.get(value);

  if (Array.isArray(value)) {
    const items: unknown[] = [];
    copies.set(value, items);
    for (const item of value) items.push(copyOf(item, copies));
    return items;
  }
  if (value instanceof Error) return copyOfError(value, copies);
  if (!isPlainObject(value)) return value;

  const fields: Bag = {};
  copies.set(value, fields);
  for (const key of Object.keys(value)) fields[key] = copyOf(read(value as Bag, key), copies);
  return fields;
}

// A DOMException, which is what a timed-out fetch rejects with, has these on its prototype.
const INHERITED_FIELDS = ['name', 'message', 'code'];

function copyOfError(error: Error, copies: Map<object, unknown>): unknown {
  const source = error as Error & Bag;
  // Plain data on a plain prototype: an accessor of the error's own class may refuse any other instance.
  const copy = Object.create(Error.prototype) as object;
  copies.set(error, copy);
  const define = (key: string, value: unknown, enumerable = false): unknown =>
    Object.defineProperty(copy, key, { value, enumerable, writable: true, configurable: true });

  define('constructor', error.constructor);
  for (const key of INHERITED_FIELDS) if (key in error) define(key, copyOf(read(source, key), copies));
  for (const key of Object.getOwnPropertyNames(error)) {
    if (carriesValues(source, key)) continue;
    const value = key === 'stack' ? copyOfStack(error) : copyOf(read(source, key), copies);
    define(key, value, Object.prototype.propertyIsEnumerable.call(error, key));
  }
  return copy;
}

/** Logging must not throw at a caller on its way to a fallback, so a getter that does is written as text. */
function read(source: Bag, key: string): unknown {
  try {
    return source[key];
  } catch {
    return '[Unreadable]';
  }
}

const copyOfStack = ({ stack, message }: Error): string | undefined =>
  typeof stack === 'string' ? stackWithoutQueryValues(stack, message) : stack;

function carriesValues(error: Bag, key: string): boolean {
  if (key === 'params') return typeof error.query === 'string';
  return PG_VALUE_FIELDS.has(key) && typeof error.severity === 'string';
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
