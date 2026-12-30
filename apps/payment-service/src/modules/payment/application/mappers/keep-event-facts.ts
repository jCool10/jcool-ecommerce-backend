const EVENT_FIELDS = ['id', 'type', 'created'];

const OBJECT_FIELDS = [
  'id',
  'object',
  'payment_intent',
  'payment_status',
  'status',
  'amount_total',
  'amount',
  'currency',
];

/**
 * The part of a provider event worth storing, in its own shape so every reader still works on it.
 * The rest names the buyer: email, address and card details arrive with each delivery.
 */
export function keepEventFacts(payload: unknown): Record<string, unknown> {
  const event = asRecord(payload);
  return {
    ...pickScalars(event, EVENT_FIELDS),
    data: { object: pickScalars(asRecord(asRecord(event?.data)?.object), OBJECT_FIELDS) },
  };
}

// Scalars only: Stripe expands a reference such as `payment_intent` into the whole object on request.
function pickScalars(source: Record<string, unknown> | undefined, fields: string[]): Record<string, unknown> {
  return Object.fromEntries(
    fields.flatMap((field) => {
      const value = source?.[field];
      return value === undefined || typeof value === 'object' ? [] : [[field, value]];
    }),
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}
