import { uuid } from 'drizzle-orm/pg-core';

/** Every row id and every reference to one, so the storage of ids is decided here alone. */
export const entityId = (name: string) => uuid(name);
