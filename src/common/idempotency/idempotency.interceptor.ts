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
import { sha256 } from '../utils/token';
import {
  IDEMPOTENCY_BODY_CONTEXT,
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_LOCK_SEC,
  IDEMPOTENCY_MAX_BODY_BYTES,
  IDEMPOTENCY_TTL_SEC,
  IDEMPOTENCY_USER_MAX_RECORDS,
  IDEMPOTENT_BODY_HEADER,
  IDEMPOTENT_BODY_OMITTED,
  IDEMPOTENT_KEY,
  IDEMPOTENT_REPLAYED_HEADER,
  canonicalRoutePath,
  idempotencyCountKey,
  idempotencyRedisKey,
  parseRecord,
  readIdempotencyKey,
  requestFingerprint,
  type IdempotencyRecord,
  type IdempotentOptions,
} from './idempotency.rules';

// claim the key or return what's there; a user over the record cap gets the window's ttl
const CLAIM_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then return current end
local count = tonumber(redis.call('GET', KEYS[2]) or '0')
if count >= tonumber(ARGV[3]) then
  local ttl = redis.call('TTL', KEYS[2])
  if ttl < 1 then ttl = 1 end
  return ttl
end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], ARGV[4]) end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return false
`;

// replace only our own pending record; a release gives the user's slot back
const SETTLE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
  if tonumber(redis.call('GET', KEYS[2]) or '0') > 0 then redis.call('DECR', KEYS[2]) end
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

    const countKey = idempotencyCountKey(req.auth.userId);
    let existing: string | number | null;
    try {
      existing = (await this.redis.client.eval(
        CLAIM_SCRIPT,
        2,
        redisKey,
        countKey,
        pending,
        IDEMPOTENCY_LOCK_SEC,
        IDEMPOTENCY_USER_MAX_RECORDS,
        IDEMPOTENCY_TTL_SEC,
      )) as string | number | null;
    } catch (err) {
      this.logger.warn(`Could not check the Idempotency-Key: ${String(err)}`);
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.AUTH_UNAVAILABLE,
      );
    }

    if (typeof existing === 'number') {
      // too many records this window: refused, so the app's outbox retries later
      this.logger.warn(
        `User ${req.auth.userId} is over ${IDEMPOTENCY_USER_MAX_RECORDS} idempotency records`,
      );
      res.setHeader('Retry-After', String(existing));
      throw new AppException(HttpStatus.TOO_MANY_REQUESTS, ERROR.RATE_LIMITED);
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
        res.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
        if (!('sealed' in record)) {
          // body was too big to keep: same status, no body; the app refetches
          res.status(record.status);
          res.setHeader(IDEMPOTENT_BODY_HEADER, IDEMPOTENT_BODY_OMITTED);
          return of(null);
        }
        const body = await this.open(req.auth.userId, record.sealed);
        res.status(record.status);
        return of(body);
      }
      // Pending (or unreadable, which only a bug could write): wait.
      throw new AppException(HttpStatus.CONFLICT, ERROR.REQUEST_IN_PROGRESS);
    }

    const userId = req.auth.userId;
    return next.handle().pipe(
      mergeMap((body: unknown) =>
        from(
          this.keep(
            userId,
            redisKey,
            countKey,
            pending,
            fingerprint,
            res,
            body,
          ),
        ).pipe(mergeMap(() => of(body))),
      ),
      catchError((err: unknown) =>
        from(this.settle(redisKey, countKey, pending, '', 'release')).pipe(
          mergeMap(() => throwError(() => err)),
        ),
      ),
    );
  }

  // stores status and body (encrypted), or status + hash for a big body; never fails the request
  private async keep(
    userId: string,
    redisKey: string,
    countKey: string,
    pending: string,
    fingerprint: string,
    res: Response,
    body: unknown,
  ): Promise<void> {
    const json = JSON.stringify(body ?? null);
    if (Buffer.byteLength(json) > IDEMPOTENCY_MAX_BODY_BYTES) {
      const omitted: IdempotencyRecord = {
        state: 'done',
        fingerprint,
        status: res.statusCode,
        omitted: true,
        bodyHash: sha256(json),
      };
      return this.settle(
        redisKey,
        countKey,
        pending,
        JSON.stringify(omitted),
        'keep',
      );
    }
    let sealed: string;
    try {
      sealed = Buffer.from(
        await this.crypto.encryptFor(userId, json, IDEMPOTENCY_BODY_CONTEXT),
      ).toString('base64');
    } catch (err) {
      // no body to replay: release so a retry runs again
      this.logger.warn(
        `Could not seal the Idempotency-Key result: ${(err as Error).name}`,
      );
      return this.settle(redisKey, countKey, pending, '', 'release');
    }
    const done: IdempotencyRecord = {
      state: 'done',
      fingerprint,
      status: res.statusCode,
      sealed,
    };
    return this.settle(
      redisKey,
      countKey,
      pending,
      JSON.stringify(done),
      'keep',
    );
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
    countKey: string,
    pending: string,
    value: string,
    what: 'keep' | 'release',
  ): Promise<void> {
    try {
      await this.redis.client.eval(
        SETTLE_SCRIPT,
        2,
        redisKey,
        countKey,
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
