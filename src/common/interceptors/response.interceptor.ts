import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Response } from 'express';
import { map, Observable } from 'rxjs';

/**
 * Wraps every successful response as `{ data }`.
 * Empty responses (204, 304 from an ETag match) are sent without a body.
 */
@Injectable()
export class ResponseInterceptor implements NestInterceptor {
  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<{ data: unknown } | undefined> {
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      map((data: unknown) => {
        if (res.statusCode === 204 || res.statusCode === 304) return undefined;
        return { data: data ?? null };
      }),
    );
  }
}
