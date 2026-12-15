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

/**
 * Claims the key, or returns what is already there. One script, so two
 * requests with the same key can never both claim it.
 * KEYS[1] the key; ARGV[1] the pending record; ARGV[2] lock seconds.
 */
const CLAIM_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then return current end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return false
`;

/**
 * Replaces our own pending record (and nothing else: if the lock ran out
 * and another request claimed the key, that one is left alone).
 * KEYS[1]; ARGV[1] our pending record; ARGV[2] the new value ('' deletes);
 * ARGV[3] TTL seconds.
 */
const SETTLE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
end
return 1
`;

/**
 * `@Idempotent()` routes (docs/backend.md section 15). For a signed-in
 * request with an `Idempotency-Key` header (8–128 of `A–Z a–z 0–9 _ -`):
 *
 * - **First time:** the key is claimed (60 s lock), the handler runs, and a
 *   success (any 2xx, its status and body) is kept for 24 hours.
 * - **Same key, same request** (body and query, key order ignored): the
 *   kept response is replayed without running the handler, with
 *   `Idempotent-Replayed: true`. Still running: 409 REQUEST_IN_PROGRESS.
 * - **Same key, different request:** 422 IDEMPOTENCY_KEY_REUSED, never the
 *   old response.
 * - **Errors are not kept**, 4xx or 5xx: the claim is released, so a retry
 *   with the same key runs again. An error means nothing was created (the
 *   actions run in one transaction), and keeping a 4xx would pin a passing
 *   state (CIRCLE_FULL until someone leaves, a lockout) for a day.
 * - **Keys are per user and route:** two people can use the same key. The
 *   route is the matched pattern with its params (`canonicalRoutePath`), so a
 *   trailing slash or another letter case is the same route.
 * - **Missing header:** 400 IDEMPOTENCY_KEY_INVALID, unless the route says
 *   `@Idempotent({ required: false })`. Malformed is always 400.
 * - **Redis down:** 503 AUTH_UNAVAILABLE, fail closed like SessionGuard:
 *   running unprotected could create the thing twice.
 * - **The kept body is encrypted** with the caller's data key
 *   (`idempotency.response`): a response can carry testimonies and requests, and
 *   Redis only ever holds ciphertext of what people write.
 *
 * Runs inside the global ResponseInterceptor, so it keeps the handler's own
 * return value and the `{ data }` envelope is added on replay as usual.
 */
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

  /** Stores the response (its body encrypted). Never fails the request, like `settle`. */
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
      // Without the body nothing can be replayed: release, so a retry runs again
      // (as after an error) rather than waiting out the lock.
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

  /** A kept body, decrypted. A record that can't be opened is answered like Redis down. */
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

  /**
   * Stores the response or releases the claim. Never fails the request: the
   * action already happened (or failed) and its answer must reach the phone.
   * If this write is lost, the lock runs out after 60 s.
   */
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
