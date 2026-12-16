import { applyDecorators, SetMetadata, UseInterceptors } from '@nestjs/common';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { IDEMPOTENT_KEY, type IdempotentOptions } from './idempotency.rules';

// make a signed-in create route safe to retry (see IdempotencyInterceptor)
export const Idempotent = (options: IdempotentOptions = {}) =>
  applyDecorators(
    SetMetadata(IDEMPOTENT_KEY, { required: options.required ?? true }),
    UseInterceptors(IdempotencyInterceptor),
  );
