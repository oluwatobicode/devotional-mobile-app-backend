import { HttpException, HttpStatus } from '@nestjs/common';

export interface ErrorBody {
  code: string;
  message: string;
}

// error to throw from services → { error: { code, message } }
export class AppException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly error: ErrorBody,
    // for logs only, never sent to the client
    readonly reason?: string,
  ) {
    super(error, status);
  }
}
