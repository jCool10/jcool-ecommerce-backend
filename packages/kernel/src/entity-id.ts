// Stricter than Postgres, which also reads a UUID without hyphens or in braces.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id from outside in the one spelling used inside: lower case, as Postgres returns it. Null when it is no id.
 * Two spellings of one id must never meet a `===`, a Map key or a Redis key. Any UUID version passes: an id
 * nobody minted is simply not found.
 */
export function parseEntityId(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

/** For an id that should already be in that spelling. */
export function isEntityId(value: unknown): value is string {
  return typeof value === 'string' && parseEntityId(value) === value;
}
