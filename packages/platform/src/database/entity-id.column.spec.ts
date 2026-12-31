import { pgTable } from 'drizzle-orm/pg-core';
import { entityId } from './entity-id.column';

describe('entityId column', () => {
  it('declares a postgres uuid under the name given', () => {
    const { userId } = pgTable('rows', { userId: entityId('user_id') });

    expect(userId.getSQLType()).toBe('uuid');
    expect(userId.name).toBe('user_id');
  });
});
