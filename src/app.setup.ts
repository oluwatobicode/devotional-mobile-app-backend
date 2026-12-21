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

// JSON body limit for POST /sync/push (500 changes). Every other route keeps Express's 100 KB.
export const SYNC_PUSH_BODY_LIMIT = '2mb';
const SYNC_PUSH_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const SYNC_PUSH_PATH = `/${API_PREFIX}/sync/push`;

// /sync/push json parser: token checked first, no valid token → 401, body dropped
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

// Reads and drops a request body (never buffered), then calls `done`.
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

// http setup shared by main.ts and the e2e tests; `production` only for tests
export function configureApp(
  app: NestExpressApplication,
  { production = isProduction }: { production?: boolean } = {},
): void {
  app.useLogger(app.get(Logger));

  // one proxy in front (nginx sets X-Forwarded-For $remote_addr); API bound to loopback
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // JSON-only API for a mobile app: no CORS, no CSP needed outside Swagger.
  app.use(helmet({ contentSecurityPolicy: production ? undefined : false }));

  // before app.init() so it runs ahead of nest's 100 kb parser
  app.use(SYNC_PUSH_PATH, syncPushBodyParser(app.get(AccessTokenService)));

  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();

  // never in production: /docs maps every route
  if (!production) {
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
