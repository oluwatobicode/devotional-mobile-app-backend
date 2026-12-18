import {
  type ArgumentMetadata,
  HttpStatus,
  Injectable,
  type PipeTransform,
} from '@nestjs/common';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import { containsNul, NUL_MESSAGE } from '../utils/no-nul';

// global (APP_PIPE): a NUL in any query or route param is 400, never a postgres 500
@Injectable()
export class NoNulPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    // bodies are checked by ZodValidationPipe (sync push opts out); custom values are ours
    if (metadata.type !== 'query' && metadata.type !== 'param') return value;
    if (containsNul(value)) {
      throw new AppException(HttpStatus.BAD_REQUEST, {
        code: ERROR.VALIDATION_FAILED.code,
        message: NUL_MESSAGE,
      });
    }
    return value;
  }
}
