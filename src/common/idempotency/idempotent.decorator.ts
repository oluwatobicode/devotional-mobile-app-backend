import { applyDecorators, SetMetadata, UseInterceptors } from '@nestjs/common';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { IDEMPOTENT_KEY, type IdempotentOptions } from './idempotency.rules';

/**
 * Makes a signed-in route that creates something safe to retry
 * (docs/backend.md section 15):
 *
 *   @Post() @Idempotent() create(…) { … }
 *
 * The first response to an `Idempotency-Key` (status and body) is kept in
 * Redis for 24 hours, per user and route, and replayed for the same key.
 * See IdempotencyInterceptor for the rules.
 */
export const Idempotent = (options: IdempotentOptions = {}) =>
  applyDecorators(
    SetMetadata(IDEMPOTENT_KEY, { required: options.required ?? true }),
    UseInterceptors(IdempotencyInterceptor),
  );
