import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  ORDER_REPOSITORY,
  type AdminOrderListQuery,
  type OrderKeysetPage,
  type OrderListCursor,
  type OrderListQuery,
  type OrderPage,
  type OrderPageQuery,
  type OrderRepositoryPort,
} from './ports/order-repository.port';
import { loadOrderView, toView, type OrderView } from './order-view.mapper';

/** Page mode fills every field; cursor mode runs no count, so `total`, `page` and `totalPages` are null. */
export interface OrderPageView {
  items: OrderView[];
  total: number | null;
  page: number | null;
  pageSize: number;
  totalPages: number | null;
  nextCursor: OrderListCursor | null;
}

/**
 * Buyer reads are user-scoped at the repository, so someone else's id is indistinguishable from one
 * that does not exist. The admin reads drop that scope and rely on the admin controller's role guard.
 */
@Injectable()
export class OrderQueryService {
  constructor(
    @Inject(ORDER_REPOSITORY)
    private readonly orderRepo: OrderRepositoryPort,
  ) {}

  getOne(userId: string, orderId: string): Promise<OrderView> {
    return loadOrderView(this.orderRepo, orderId, userId);
  }

  async list(userId: string, query: OrderListQuery): Promise<OrderPageView> {
    return 'after' in query
      ? toKeysetView(await this.orderRepo.findKeysetPageForUser(userId, query), query.pageSize)
      : toPageView(await this.orderRepo.findPageForUser(userId, query), query);
  }

  async adminList(query: AdminOrderListQuery): Promise<OrderPageView> {
    return 'after' in query
      ? toKeysetView(await this.orderRepo.findKeysetPage(query), query.pageSize)
      : toPageView(await this.orderRepo.findPage(query), query);
  }

  async adminGetOne(orderId: string): Promise<OrderView> {
    const order = await this.orderRepo.findById(orderId);
    if (!order) {
      throw new NotFoundException(`Order not found: ${orderId}`);
    }
    return toView(order);
  }
}

function toPageView({ items, total, nextCursor }: OrderPage, { page, pageSize }: OrderPageQuery): OrderPageView {
  return {
    items: items.map(toView),
    total,
    page,
    pageSize,
    totalPages: pageSize > 0 ? Math.ceil(total / pageSize) : 0,
    nextCursor,
  };
}

function toKeysetView({ items, nextCursor }: OrderKeysetPage, pageSize: number): OrderPageView {
  return { items: items.map(toView), total: null, page: null, pageSize, totalPages: null, nextCursor };
}
