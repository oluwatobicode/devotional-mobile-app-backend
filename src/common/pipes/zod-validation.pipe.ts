import { HttpStatus, Injectable, PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import { containsNul, NUL_MESSAGE } from '../utils/no-nul';

// validate against a zod schema; the first issue's message reaches the user
@Injectable()
export class ZodValidationPipe<T extends z.ZodType> implements PipeTransform {
  // allowNul: only for sync push, whose changes are refused one by one, never as a batch
  constructor(
    private readonly schema: T,
    private readonly opts: { allowNul?: boolean } = {},
  ) {}

  transform(value: unknown): z.output<T> {
    // every validated body, query and param: NUL never reaches postgres
    if (!this.opts.allowNul && containsNul(value)) {
      throw new AppException(HttpStatus.BAD_REQUEST, {
        code: ERROR.VALIDATION_FAILED.code,
        message: NUL_MESSAGE,
      });
    }
    const result = this.schema.safeParse(value, {
      error: () => ERROR.VALIDATION_FAILED.message,
    });
    if (result.success) return result.data;

    throw new AppException(HttpStatus.BAD_REQUEST, {
      code: ERROR.VALIDATION_FAILED.code,
      message:
        result.error.issues[0]?.message ?? ERROR.VALIDATION_FAILED.message,
    });
  }
}
