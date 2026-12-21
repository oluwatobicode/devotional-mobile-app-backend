import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Params } from 'nestjs-pino';
import { env, isProduction } from './env.validation';

const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function requestId(header: string | string[] | undefined): string {
  return typeof header === 'string' && REQUEST_ID.test(header)
    ? header
    : randomUUID();
}

// /v1/invites/<code>[/accept] → /v1/invites/:code: a live code opens a circle
const INVITE_PATH = /^(\/v1\/invites\/)[^/?#]+/i;

// the request path as logged: no query string, invite codes masked
export function logPath(url: string | undefined): string | undefined {
  const path = url?.split('?')[0];
  return path?.replace(INVITE_PATH, '$1:code');
}

export const loggerConfig: Params = {
  pinoHttp: {
    level: env.NODE_ENV === 'test' ? 'silent' : isProduction ? 'info' : 'debug',
    transport: isProduction
      ? undefined
      : { target: 'pino-pretty', options: { singleLine: true } },
    genReqId: (req: IncomingMessage) => requestId(req.headers['x-request-id']),
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["idempotency-key"]',
      ],
      remove: true,
    },
    serializers: {
      req: (req: { id: string; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        url: logPath(req.url),
      }),
    },
    autoLogging: {
      ignore: (req) => req.url?.startsWith('/v1/health') ?? false,
    },
  },
};
