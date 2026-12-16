import {
  CallHandler,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { catchError, from, mergeMap, Observable, of, throwError } from 'rxjs';
import { RedisService } from '../../redis/redis.service';
import { ERROR } from '../constants/messages.config';
import { CryptoService } from '../crypto/crypto.service';
import { AppException } from '../errors/app.exception';
import type { AppRequest } from '../types/request.types';
import {
  IDEMPOTENCY_BODY_CONTEXT,
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_LOCK_SEC,
  IDEMPOTENCY_TTL_SEC,
  IDEMPOTENT_KEY,
  IDEMPOTENT_REPLAYED_HEADER,
  canonicalRoutePath,
  idempotencyRedisKey,
  parseRecord,
  readIdempotencyKey,
  requestFingerprint,
  type IdempotencyRecord,
  type IdempotentOptions,
} from './idempotency.rules';

// claim the key or return what's there, atomically
const CLAIM_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then return current end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return false
`;

// replace only our own pending record
const SETTLE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
end
return 1
`;

// idempotent routes: replay 2xx for 24h, errors not kept, body encrypted, fail closed
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly redis: RedisService,
    private readonly crypto: CryptoService,
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const options = this.reflector.get<IdempotentOptions | undefined>(
      IDEMPOTENT_KEY,
      context.getHandler(),
    );
    if (!options || context.getType() !== 'http') return next.handle();

    const http = context.switchToHttp();
    const req = http.getRequest<AppRequest>();
    const res = http.getResponse<Response>();

    const key = readIdempotencyKey(
      req.headers[IDEMPOTENCY_HEADER],
      options.required ?? true,
    );
    if (key === null) return next.handle();
    if (!req.auth) {
      // A programming error: keys are scoped per user.
      throw new Error('@Idempotent() is only for signed-in routes');
    }

    const redisKey = idempotencyRedisKey(
      req.auth.userId,
      req.method,
      // The matched route, not the raw path: `/circles/` and `/Circles` are one route.
      canonicalRoutePath(
        (req.route as { path?: unknown } | undefined)?.path,
        req.params,
        req.path,
      ),
      key,
    );
    const fingerprint = requestFingerprint(req.body, req.query);
    const pending = JSON.stringify({
      state: 'pending',
      fingerprint,
      claim: randomUUID(),
    } satisfies IdempotencyRecord);

    let existing: string | null;
    try {
      existing = (await this.redis.client.eval(
        CLAIM_SCRIPT,
        1,
        redisKey,
        pending,
        IDEMPOTENCY_LOCK_SEC,
      )) as string | null;
    } catch (err) {
      this.logger.warn(`Could not check the Idempotency-Key: ${String(err)}`);
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }

    if (existing !== null) {
      const record = parseRecord(existing);
      if (record && record.fingerprint !== fingerprint) {
        throw new AppException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ERROR.IDEMPOTENCY_KEY_REUSED,
        );
      }
      if (record?.state === 'done') {
        const body = await this.open(req.auth.userId, record.sealed);
        res.status(record.status);
        res.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
        return of(body);
      }
      // Pending (or unreadable, which only a bug could write): wait.
      throw new AppException(HttpStatus.CONFLICT, ERROR.REQUEST_IN_PROGRESS);
    }

    const userId = req.auth.userId;
    return next.handle().pipe(
      mergeMap((body: unknown) =>
        from(this.keep(userId, redisKey, pending, fingerprint, res, body)).pipe(
          mergeMap(() => of(body)),
        ),
      ),
      catchError((err: unknown) =>
        from(this.settle(redisKey, pending, '', 'release')).pipe(
          mergeMap(() => throwError(() => err)),
        ),
      ),
    );
  }

  // Stores the response (its body encrypted). Never fails the request, like `settle`.
  private async keep(
    userId: string,
    redisKey: string,
    pending: string,
    fingerprint: string,
    res: Response,
    body: unknown,
  ): Promise<void> {
    let sealed: string;
    try {
      sealed = Buffer.from(
        await this.crypto.encryptFor(
          userId,
          JSON.stringify(body ?? null),
          IDEMPOTENCY_BODY_CONTEXT,
        ),
      ).toString('base64');
    } catch (err) {
      // no body to replay: release so a retry runs again
      this.logger.warn(
        `Could not seal the Idempotency-Key result: ${(err as Error).name}`,
      );
      return this.settle(redisKey, pending, '', 'release');
    }
    const done: IdempotencyRecord = {
      state: 'done',
      fingerprint,
      status: res.statusCode,
      sealed,
    };
    return this.settle(redisKey, pending, JSON.stringify(done), 'keep');
  }

  // A kept body, decrypted. A record that can't be opened is answered like Redis down.
  private async open(userId: string, sealed: string): Promise<unknown> {
    try {
      const json = await this.crypto.decryptFor(
        userId,
        Buffer.from(sealed, 'base64'),
        IDEMPOTENCY_BODY_CONTEXT,
      );
      return JSON.parse(json) as unknown;
    } catch (err) {
      this.logger.warn(
        `Could not open the Idempotency-Key result: ${(err as Error).name}`,
      );
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }
  }

  // store or release; never fails the request (lock expires after 60 s)
  private async settle(
    redisKey: string,
    pending: string,
    value: string,
    what: 'keep' | 'release',
  ): Promise<void> {
    try {
      await this.redis.client.eval(
        SETTLE_SCRIPT,
        1,
        redisKey,
        pending,
        value,
        IDEMPOTENCY_TTL_SEC,
      );
    } catch (err) {
      this.logger.warn(
        `Could not ${what} the Idempotency-Key result: ${String(err)}`,
      );
    }
  }
}
