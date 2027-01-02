import { ConflictException } from '@nestjs/common';
import { MAX_PENDING_ORDERS_PER_USER } from '../order.constants';

export const tooManyPendingOrders = (): ConflictException =>
  new ConflictException(
    `Too many pending orders (max ${MAX_PENDING_ORDERS_PER_USER}); pay, cancel, or wait for one to expire before checking out again`,
  );
