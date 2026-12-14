import { HttpStatus, Injectable, PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';

/**
 * Validates a body, query or param against a Zod schema.
 *
 *   @Post() create(@Body(new ZodValidationPipe(createCircleSchema)) dto: CreateCircleDto)
 *
 * The first issue's message is shown to the user, so write friendly messages
 * in the schemas (`z.string().min(1, 'Please add a name.')`).
 */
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
