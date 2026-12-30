import { ConflictException, NotFoundException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import type { DrizzleTx } from '@shared/infrastructure/database';
import { categories } from './schema/catalog.schema';

// Any fixed pair names the lock; it only has to stay put and differ from this database's others.
const CATEGORY_TREE_LOCK_KEY = [20_261_230, 1] as const;

/**
 * Taken before any category row by a move that names a parent. Two crossing moves each lock only
 * their own row, so without it both would find no cycle and commit one between them.
 */
export async function lockCategoryTree(tx: DrizzleTx): Promise<void> {
  const [space, key] = CATEGORY_TREE_LOCK_KEY;
  await tx.execute(sql`select pg_advisory_xact_lock(${space}::int, ${key}::int)`);
}

// FOR SHARE rather than a plain read: it conflicts with the archive's FOR UPDATE, so of two
// concurrent writers one always sees the other's committed state.
export async function lockCategory(tx: DrizzleTx, categoryId: string): Promise<{ archivedAt: Date | null } | null> {
  const [row] = await tx
    .select({ archivedAt: categories.archivedAt })
    .from(categories)
    .where(eq(categories.id, categoryId))
    .for('share');
  return row ?? null;
}

export async function lockLiveCategory(tx: DrizzleTx, categoryId: string): Promise<void> {
  const category = await lockCategory(tx, categoryId);
  if (!category || category.archivedAt !== null) {
    throw new NotFoundException(`Category not found: ${categoryId}`);
  }
}

/** The caller holds the tree lock, so the ancestors read here cannot move before it commits. */
export async function assertNoCycle(tx: DrizzleTx, categoryId: string, parentId: string): Promise<void> {
  // UNION, not UNION ALL: it stops at a row already seen, so a cycle stored before this check existed
  // ends the walk instead of running forever.
  const { rows } = await tx.execute(sql`
    with recursive ancestors as (
      select id, parent_id from categories where id = ${parentId}::bigint
      union
      select parent.id, parent.parent_id from categories parent join ancestors on parent.id = ancestors.parent_id
    )
    select 1 from ancestors where id = ${categoryId}::bigint`);
  if (rows.length > 0) {
    throw new ConflictException('A category cannot be moved under itself or one of its descendants');
  }
}
