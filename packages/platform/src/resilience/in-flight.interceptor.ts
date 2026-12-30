import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { Response } from 'express';
import { type Observable, defer, finalize, of } from 'rxjs';
import { startHandling } from './in-flight-slots';

/**
 * Tells the in-flight limits when a handler runs. Register it as the first `APP_INTERCEPTOR`: a
 * request it drops must reach no other interceptor, which would log and count an answer never given.
 */
@Injectable()
export class InFlightInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const response = context.switchToHttp().getResponse<Response>();

    return defer(() => {
      const done = startHandling(response);
      return done ? next.handle().pipe(finalize(done)) : of(undefined);
    });
  }
}
