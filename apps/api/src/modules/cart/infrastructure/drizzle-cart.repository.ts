import { Inject, Injectable } from '@nestjs/common';
import { and, count, eq, ne, sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from '@shared/infrastructure/database';
import { ID_GENERATOR, type IdGeneratorPort, mintOne } from '@shared/identity/id-generator.port';
import { CartItem } from '../domain/cart-item.entity';
import type { CartRepositoryPort } from '../application/ports/cart-repository.port';
import { MAX_CART_LINES, MAX_LINE_QUANTITY } from '../cart.constants';
import { cartItems, carts } from './schema/cart.schema';

// Accumulate-on-add is a single upsert on the (cartId, skuId) unique index — race-safe without a
// read-modify-write.
@Injectable()
export class DrizzleCartRepository implements CartRepositoryPort {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    @Inject(ID_GENERATOR) private readonly idGenerator: IdGeneratorPort,
  ) {}

  async ensureCartId(userId: string): Promise<string> {
    // Read-first so only a first-time user reaches the INSERT. Still race-safe — a lost insert race
    // (DO NOTHING returns no row) falls through to the re-read.
    const found = await this.findCartId(userId);
    if (found) {
      return found;
    }
    const [created] = await this.db
      .insert(carts)
      .values({ id: await mintOne(this.idGenerator), userId })
      .onConflictDoNothing({ target: carts.userId })
      .returning({ id: carts.id });
    if (created) {
      return created.id;
    }
    const existing = await this.findCartId(userId);
    if (!existing) {
      throw new Error(`Cart could not be ensured for user ${userId}`);
    }
    return existing;
  }

  async findCartId(userId: string): Promise<string | null> {
    const [row] = await this.db.select({ id: carts.id }).from(carts).where(eq(carts.userId, userId)).limit(1);
    return row?.id ?? null;
  }

  async findItems(cartId: string): Promise<CartItem[]> {
    const rows = await this.db
      .select({ skuId: cartItems.skuId, quantity: cartItems.quantity })
      .from(cartItems)
      .where(eq(cartItems.cartId, cartId))
      .orderBy(cartItems.createdAt, cartItems.id);
    return rows.map((row) => CartItem.of(row.skuId, row.quantity));
  }

  async addItem(cartId: string, skuId: string, quantity: number): Promise<boolean> {
    // Minted before the transaction opens, so no lock is held across the call.
    const id = await mintOne(this.idGenerator);
    return this.db.transaction(async (tx) => {
      await tx.select({ id: carts.id }).from(carts).where(eq(carts.id, cartId)).for('no key update');
      const [{ others }] = await tx
        .select({ others: count() })
        .from(cartItems)
        .where(and(eq(cartItems.cartId, cartId), ne(cartItems.skuId, skuId)));
      // With as many other lines as a full cart holds, this SKU has none of its own to add to.
      if (others >= MAX_CART_LINES) {
        return false;
      }
      await tx
        .insert(cartItems)
        .values({ id, cartId, skuId, quantity })
        // $onUpdate doesn't fire on a conflict SET, so bump updated_at by hand. LEAST applies the
        // MAX_LINE_QUANTITY ceiling inside the same statement, so the cap stays race-safe.
        .onConflictDoUpdate({
          target: [cartItems.cartId, cartItems.skuId],
          set: {
            quantity: sql`LEAST(${cartItems.quantity} + ${quantity}, ${MAX_LINE_QUANTITY})`,
            updatedAt: new Date(),
          },
        });
      return true;
    });
  }

  async setItemQuantity(cartId: string, skuId: string, quantity: number): Promise<boolean> {
    const updated = await this.db
      .update(cartItems)
      .set({ quantity })
      .where(and(eq(cartItems.cartId, cartId), eq(cartItems.skuId, skuId)))
      .returning({ id: cartItems.id });
    return updated.length > 0;
  }

  async removeItem(cartId: string, skuId: string): Promise<void> {
    await this.db.delete(cartItems).where(and(eq(cartItems.cartId, cartId), eq(cartItems.skuId, skuId)));
  }

  async clear(cartId: string): Promise<void> {
    await this.db.delete(cartItems).where(eq(cartItems.cartId, cartId));
  }
}
