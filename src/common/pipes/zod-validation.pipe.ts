import { HttpStatus, Injectable, PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';

// validate against a zod schema; the first issue's message reaches the user
@Injectable()
export class ZodValidationPipe<T extends z.ZodType> implements PipeTransform {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.output<T> {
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
