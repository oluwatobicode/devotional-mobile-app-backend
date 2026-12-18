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

// Fallback code + message for HttpExceptions that aren't AppExceptions.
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

// 5xx codes for expected upstream outages: no sentry, a throttled warning instead
export const UNREPORTED_CODES: ReadonlySet<string> = new Set([
  ERROR.BIBLE_UNAVAILABLE.code,
]);
// at most one warning per unreported code per minute per process
export const UNREPORTED_WARN_INTERVAL_MS = 60_000;
const lastWarnedAt = new Map<string, number>();

// for tests: forget when each code last warned
export function resetUnreportedWarnings(): void {
  lastWarnedAt.clear();
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.toResponse(exception);

    if (status >= 500) {
      if (UNREPORTED_CODES.has(body.code)) this.warnThrottled(body, exception);
      else {
        this.logger.error(exception);
        Sentry.captureException(exception);
      }
    }

    res.status(status).json({ error: body });
  }

  private warnThrottled(body: ErrorBody, exception: unknown): void {
    const now = Date.now();
    const last = lastWarnedAt.get(body.code);
    if (last !== undefined && now - last < UNREPORTED_WARN_INTERVAL_MS) return;
    lastWarnedAt.set(body.code, now);
    const reason =
      exception instanceof AppException && exception.reason
        ? exception.reason
        : 'no reason given';
    this.logger.warn(`${body.code}: ${reason}`);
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

// body parser errors are the client's fault: keep their 4xx, no sentry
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
