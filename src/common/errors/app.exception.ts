import { HttpException, HttpStatus } from '@nestjs/common';

export interface ErrorBody {
  code: string;
  message: string;
}

/**
 * The error to throw from services. Becomes
 * `{ error: { code, message } }` with the given HTTP status.
 *
 *   throw new AppException(HttpStatus.CONFLICT, ERROR.EMAIL_IN_USE);
 *   throw new AppException(HttpStatus.NOT_FOUND, { code: 'INVITE_INVALID', message: 'That code has expired.' });
 */
export class AppException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly error: ErrorBody,
  ) {
    super(error, status);
  }
}
