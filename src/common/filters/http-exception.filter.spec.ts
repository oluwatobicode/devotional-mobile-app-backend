import { HttpStatus, Logger, type ArgumentsHost } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import {
  HttpExceptionFilter,
  resetUnreportedWarnings,
  UNREPORTED_CODES,
  UNREPORTED_WARN_INTERVAL_MS,
} from './http-exception.filter';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

function respond(exception: unknown) {
  const json = jest.fn();
  const res = { status: jest.fn(() => ({ json })) };
  const host = {
    switchToHttp: () => ({ getResponse: () => res }),
  } as unknown as ArgumentsHost;
  new HttpExceptionFilter().catch(exception, host);
  const [[status]] = res.status.mock.calls as unknown as [[number]];
  const [[body]] = json.mock.calls as unknown as [[{ error: unknown }]];
  return { status, body };
}

// What body-parser / http-errors throw: an Error with status and type.
const httpError = (props: Record<string, unknown>) =>
  Object.assign(new Error('body-parser says no'), props);

describe('HttpExceptionFilter: errors that aren’t HttpExceptions', () => {
  let error: jest.SpyInstance;
  beforeEach(() => {
    (Sentry.captureException as jest.Mock).mockClear();
    error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('a body over the limit is 413 PAYLOAD_TOO_LARGE, not logged or reported', () => {
    expect(
      respond(
        httpError({ type: 'entity.too.large', status: 413, statusCode: 413 }),
      ),
    ).toEqual({
      status: 413,
      body: {
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'That’s too much to send at once.',
        },
      },
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('JSON that doesn’t parse is 400', () => {
    const { status, body } = respond(
      httpError({ type: 'entity.parse.failed', status: 400 }),
    );
    expect(status).toBe(400);
    expect(body).toEqual({
      error: {
        code: 'BAD_REQUEST',
        message: 'Something about that request wasn’t right.',
      },
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('any other 4xx status or statusCode keeps its status', () => {
    expect(
      respond(httpError({ type: 'encoding.unsupported', status: 415 })).status,
    ).toBe(415);
    expect(respond(httpError({ statusCode: 404 })).body).toEqual({
      error: { code: 'NOT_FOUND', message: 'We couldn’t find that.' },
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('anything else (no 4xx status, or a 5xx one) is still a reported 500', () => {
    for (const exception of [
      new Error('boom'),
      httpError({ status: 503 }),
      httpError({ status: '413' }),
      'a string',
      null,
    ]) {
      expect(respond(exception).status).toBe(500);
    }
    expect(Sentry.captureException).toHaveBeenCalledTimes(5);
  });
});

describe('HttpExceptionFilter: unreported codes', () => {
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;
  const unavailable = (reason?: string) =>
    new AppException(
      HttpStatus.SERVICE_UNAVAILABLE,
      ERROR.BIBLE_UNAVAILABLE,
      reason,
    );

  beforeEach(() => {
    resetUnreportedWarnings();
    (Sentry.captureException as jest.Mock).mockClear();
    error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  });
  afterEach(() => jest.restoreAllMocks());

  it('BIBLE_UNAVAILABLE is in the set', () => {
    expect(UNREPORTED_CODES.has('BIBLE_UNAVAILABLE')).toBe(true);
  });

  it('BIBLE_UNAVAILABLE keeps its 503 but isn’t sent to sentry or logged as an error', () => {
    const { status, body } = respond(
      unavailable('YouVersion bibles failed (HTTP 502)'),
    );
    expect(status).toBe(503);
    expect(body).toEqual({ error: ERROR.BIBLE_UNAVAILABLE });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'BIBLE_UNAVAILABLE: YouVersion bibles failed (HTTP 502)',
    );
  });

  it('warns at most once a minute, with the latest reason after that', () => {
    respond(unavailable('YouVersion a failed (timeout)'));
    now.mockReturnValue(1_000_000 + UNREPORTED_WARN_INTERVAL_MS - 1);
    respond(unavailable('YouVersion b failed (HTTP 503)'));
    respond(unavailable());
    expect(warn).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + UNREPORTED_WARN_INTERVAL_MS);
    respond(unavailable('YouVersion c sent an unexpected shape'));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      'BIBLE_UNAVAILABLE: YouVersion c sent an unexpected shape',
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('no reason → a generic line', () => {
    respond(unavailable());
    expect(warn).toHaveBeenCalledWith('BIBLE_UNAVAILABLE: no reason given');
  });

  it('other 5xx are still logged and sent to sentry', () => {
    respond(new AppException(HttpStatus.SERVICE_UNAVAILABLE, ERROR.UNHEALTHY));
    respond(new AppException(HttpStatus.INTERNAL_SERVER_ERROR, ERROR.INTERNAL));
    respond(new Error('boom'));
    expect(Sentry.captureException).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();
  });
});
