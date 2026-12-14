import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import type { Response } from 'express';
import { ERROR } from '../constants/messages.config';
import { AppException, ErrorBody } from '../errors/app.exception';

/** Fallback code + message for HttpExceptions that aren't AppExceptions. */
const BY_STATUS: Partial<Record<number, ErrorBody>> = {
  [HttpStatus.BAD_REQUEST]: ERROR.BAD_REQUEST,
  [HttpStatus.UNAUTHORIZED]: ERROR.UNAUTHORIZED,
  [HttpStatus.FORBIDDEN]: ERROR.FORBIDDEN,
  [HttpStatus.NOT_FOUND]: ERROR.NOT_FOUND,
  [HttpStatus.CONFLICT]: ERROR.CONFLICT,
  [HttpStatus.PAYLOAD_TOO_LARGE]: ERROR.PAYLOAD_TOO_LARGE,
  [HttpStatus.TOO_MANY_REQUESTS]: ERROR.RATE_LIMITED,
  [HttpStatus.SERVICE_UNAVAILABLE]: ERROR.UNHEALTHY,
};

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toResponse(exception);

    if (status >= 500) {
      this.logger.error(exception);
      Sentry.captureException(exception);
    }

    res.status(status).json({ error: body });
  }

  private toResponse(exception: unknown): { status: number; body: ErrorBody } {
    if (exception instanceof AppException) {
      return { status: exception.getStatus(), body: exception.error };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const fallback =
        BY_STATUS[status] ??
        (status >= 500 ? ERROR.INTERNAL : ERROR.BAD_REQUEST);
      return {
        status,
        body: { code: fallback.code, message: fallback.message },
      };
    }

    const clientError = bodyParserError(exception);
    if (clientError) return clientError;

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { code: ERROR.INTERNAL.code, message: ERROR.INTERNAL.message },
    };
  }
}

/**
 * Errors from Express's body parser (and other http-errors) aren't
 * HttpExceptions: they carry a 4xx `status` / `statusCode` and a `type`.
 * They are the client's fault, so they get that status (not a 500, and not
 * a Sentry report): a body over the limit is 413 PAYLOAD_TOO_LARGE, JSON
 * that doesn't parse is 400.
 */
function bodyParserError(
  exception: unknown,
): { status: number; body: ErrorBody } | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const { type, status, statusCode } = exception as {
    type?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };
  if (type === 'entity.too.large') {
    return {
      status: HttpStatus.PAYLOAD_TOO_LARGE,
      body: copy(ERROR.PAYLOAD_TOO_LARGE),
    };
  }
  if (type === 'entity.parse.failed') {
    return { status: HttpStatus.BAD_REQUEST, body: copy(ERROR.BAD_REQUEST) };
  }
  const code = [status, statusCode].find(
    (n): n is number =>
      Number.isInteger(n) && (n as number) >= 400 && (n as number) < 500,
  );
  if (code === undefined) return null;
  return { status: code, body: copy(BY_STATUS[code] ?? ERROR.BAD_REQUEST) };
}

const copy = (e: ErrorBody): ErrorBody => ({
  code: e.code,
  message: e.message,
});
