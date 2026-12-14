import { HttpStatus } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import express, { type RequestHandler } from 'express';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { ERROR } from './common/constants/messages.config';
import { AppException } from './common/errors/app.exception';
import { bearerToken } from './common/guards/session.guard';
import { isProduction } from './config/env.validation';
import {
  AccessTokenError,
  AccessTokenService,
} from './modules/auth/access-token.service';

export const API_PREFIX = 'v1';

/** JSON body limit for POST /sync/push (500 changes). Every other route keeps Express's 100 KB. */
export const SYNC_PUSH_BODY_LIMIT = '2mb';
const SYNC_PUSH_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const SYNC_PUSH_PATH = `/${API_PREFIX}/sync/push`;

/**
 * The JSON parser for /sync/push only. It runs before Nest's own parser,
 * which then sees the body already read and skips it. Its name must not be
 * `jsonParser`: Nest skips registering its global parser if it finds one.
 *
 * The access token is checked first (signature and expiry, no Redis), so a
 * request without a valid one is a 401 and its body is never parsed or kept:
 * it is read and dropped (up to 2 MB; past that the connection is cut), so
 * the phone still gets a clean 401 / SESSION_EXPIRED and refreshes its token
 * rather than seeing a reset connection. The session itself is still checked
 * by SessionGuard as on every route.
 */
function syncPushBodyParser(tokens: AccessTokenService): RequestHandler {
  const parse = express.json({ limit: SYNC_PUSH_BODY_LIMIT });
  return function syncPushJson(req, res, next) {
    const refuse = (expired: boolean) =>
      discardBody(req, () =>
        next(
          new AppException(
            HttpStatus.UNAUTHORIZED,
            expired ? ERROR.SESSION_EXPIRED : ERROR.UNAUTHORIZED,
          ),
        ),
      );
    const token = bearerToken(req.headers.authorization);
    if (!token) return refuse(false);
    tokens.verify(token).then(
      () => parse(req, res, next),
      (err: unknown) =>
        refuse(err instanceof AccessTokenError && err.reason === 'expired'),
    );
  };
}

/** Reads and drops a request body (never buffered), then calls `done`. */
function discardBody(req: express.Request, done: () => void): void {
  let bytes = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    done();
  };
  req.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    // Far over the limit: stop reading; the answer still goes out, then the socket closes.
    if (bytes > SYNC_PUSH_BODY_LIMIT_BYTES) {
      req.pause();
      req.unpipe();
      finish();
    }
  });
  if (req.readableEnded) return finish();
  req.on('end', finish);
  req.on('error', finish);
  req.resume();
}

/**
 * HTTP setup shared by main.ts and the e2e tests, so tests run against the
 * same prefix, headers and logger as the real server.
 */
export function configureApp(app: NestExpressApplication): void {
  app.useLogger(app.get(Logger));

  // Behind one proxy (the host's load balancer): req.ip is the real client IP,
  // which the rate limiter relies on.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // JSON-only API for a mobile app: no CORS, no CSP needed outside Swagger.
  app.use(helmet({ contentSecurityPolicy: isProduction ? undefined : false }));

  // Before app.init(), so it runs ahead of Nest's 100 KB parser. Errors
  // (401 without a valid token, 413 over 2 MB, 400 bad JSON) go through
  // HttpExceptionFilter as usual.
  app.use(SYNC_PUSH_PATH, syncPushBodyParser(app.get(AccessTokenService)));

  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();

  if (!isProduction) {
    const config = new DocumentBuilder()
      .setTitle('Lamba API')
      .setVersion('1')
      .addBearerAuth()
      .build();
    SwaggerModule.setup('docs', app, () =>
      SwaggerModule.createDocument(app, config),
    );
  }
}
