import { HttpStatus, Logger, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import type { RedisService } from '../../redis/redis.service';
import type { CryptoService } from '../crypto/crypto.service';
import { AppException } from '../errors/app.exception';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import {
  canonicalJson,
  canonicalRoutePath,
  idempotencyRedisKey,
  IDEMPOTENT_KEY,
  IDEMPOTENCY_MAX_BODY_BYTES,
  IDEMPOTENCY_USER_MAX_RECORDS,
  IDEMPOTENT_BODY_HEADER,
  parseRecord,
  readIdempotencyKey,
  requestFingerprint,
} from './idempotency.rules';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof AppException ? err.error.code : 'other';
  }
  return undefined;
};

describe('Idempotency-Key rules', () => {
  it('accepts 8–128 of A–Z a–z 0–9 _ -, such as a UUID', () => {
    for (const key of [
      'abcdEFGH',
      '0f8fad5b-d9cb-469f-a165-70867728950e',
      'a'.repeat(128),
      'under_score-dash',
    ]) {
      expect(readIdempotencyKey(key, true)).toBe(key);
    }
  });

  it('refuses short, long, odd characters and a repeated header', () => {
    for (const key of [
      'short7',
      'a'.repeat(129),
      'has space here',
      'emoji🙂emoji',
      'a/b/c/d/e/f',
      'key-one-1, key-one-1',
    ]) {
      expect(codeOf(() => readIdempotencyKey(key, true))).toBe(
        'IDEMPOTENCY_KEY_INVALID',
      );
    }
    expect(codeOf(() => readIdempotencyKey(['a', 'b'], false))).toBe(
      'IDEMPOTENCY_KEY_INVALID',
    );
  });

  it('a missing header is 400 when required, otherwise null', () => {
    expect(codeOf(() => readIdempotencyKey(undefined, true))).toBe(
      'IDEMPOTENCY_KEY_INVALID',
    );
    expect(codeOf(() => readIdempotencyKey('', true))).toBe(
      'IDEMPOTENCY_KEY_INVALID',
    );
    expect(readIdempotencyKey(undefined, false)).toBeNull();
  });

  it('fingerprints ignore key order but not values', () => {
    const a = requestFingerprint({ name: 'Family', size: 2 }, {});
    expect(requestFingerprint({ size: 2, name: 'Family' }, {})).toBe(a);
    expect(requestFingerprint({ name: 'Family', size: 3 }, {})).not.toBe(a);
    expect(
      requestFingerprint({ name: 'Family', size: 2 }, { x: '1' }),
    ).not.toBe(a);
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: undefined })).toBe(
      '{"b":[{"c":2,"d":1}]}',
    );
    expect(requestFingerprint(undefined, undefined)).toBe(
      requestFingerprint(null, null),
    );
  });

  it('keys are per user, method and real path', () => {
    const k = idempotencyRedisKey('u1', 'post', '/v1/circles', 'key-12345');
    expect(k).toMatch(/^idempotency:u1:[0-9a-f]{32}:key-12345$/);
    expect(
      idempotencyRedisKey('u2', 'POST', '/v1/circles', 'key-12345'),
    ).not.toBe(k);
    expect(
      idempotencyRedisKey('u1', 'POST', '/v1/circles/x', 'key-12345'),
    ).not.toBe(k);
    expect(idempotencyRedisKey('u1', 'POST', '/v1/circles', 'key-12345')).toBe(
      k,
    );
  });

  it('scopes a key to the matched route and its params, not the raw spelling', () => {
    const id = 'a1b2c3d4-0000-4000-8000-00000000000a';
    // The app's spelling gives exactly the request path (records kept before still match).
    expect(canonicalRoutePath('/v1/circles', {}, '/v1/circles')).toBe(
      '/v1/circles',
    );
    expect(
      canonicalRoutePath(
        '/v1/circles/:id/nudges',
        { id },
        `/v1/circles/${id}/nudges`,
      ),
    ).toBe(`/v1/circles/${id}/nudges`);
    // A trailing slash or another letter case: the same route.
    expect(canonicalRoutePath('/v1/circles', {}, '/v1/circles/')).toBe(
      '/v1/circles',
    );
    expect(canonicalRoutePath('/v1/circles', {}, '/v1/Circles')).toBe(
      '/v1/circles',
    );
    expect(
      canonicalRoutePath(
        '/v1/circles/:id/nudges',
        { id },
        `/V1/Circles/${id}/Nudges/`,
      ),
    ).toBe(`/v1/circles/${id}/nudges`);
    // Params keep their case and are encoded like a path.
    expect(
      canonicalRoutePath(
        '/v1/invites/:code/accept',
        { code: 'LAMBA-7Q2K' },
        '',
      ),
    ).toBe('/v1/invites/LAMBA-7Q2K/accept');
    expect(canonicalRoutePath('/v1/x/:a', { a: 'b/c' }, '')).toBe(
      '/v1/x/b%2Fc',
    );
    // No usable pattern: the request path without a trailing slash.
    expect(canonicalRoutePath(undefined, {}, '/v1/things/')).toBe('/v1/things');
    expect(canonicalRoutePath('/v1/*rest', {}, '/v1/a/')).toBe('/v1/a');
    expect(canonicalRoutePath('/v1/x/:a', {}, '/v1/x/y/')).toBe('/v1/x/y');
    expect(canonicalRoutePath(undefined, {}, '/')).toBe('/');
  });
});

describe('IdempotencyInterceptor', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
  );
  afterEach(() => jest.restoreAllMocks());

  function setup(evalImpl: (...args: unknown[]) => Promise<unknown>) {
    const reflector = new Reflector();
    jest
      .spyOn(reflector, 'get')
      .mockImplementation((key: unknown) =>
        key === IDEMPOTENT_KEY ? { required: true } : undefined,
      );
    const evalFn = jest.fn(evalImpl);
    const redis = { client: { eval: evalFn } } as unknown as RedisService;
    const res = { statusCode: 201, status: jest.fn(), setHeader: jest.fn() };
    const req = {
      headers: { 'idempotency-key': 'key-12345678' },
      auth: { userId: 'u1', sessionId: 's1' },
      method: 'POST',
      path: '/v1/things',
      body: { name: 'x' },
      query: {},
    };
    const context = {
      getType: () => 'http',
      getHandler: () => () => undefined,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ExecutionContext;
    // A stand-in key: "encrypts" by prefixing, so the test can see it was used.
    const crypto = {
      encryptFor: jest.fn((_u: string, text: string) =>
        Promise.resolve(Buffer.from(`sealed:${text}`)),
      ),
      decryptFor: jest.fn((_u: string, data: Uint8Array) =>
        Promise.resolve(
          Buffer.from(data)
            .toString()
            .replace(/^sealed:/, ''),
        ),
      ),
    } as unknown as CryptoService;
    return {
      interceptor: new IdempotencyInterceptor(reflector, redis, crypto),
      context,
      evalFn,
      req,
    };
  }

  it('Redis down: 503 AUTH_UNAVAILABLE, and the handler never runs', async () => {
    const { interceptor, context } = setup(() =>
      Promise.reject(new Error('ECONNREFUSED')),
    );
    const handle = jest.fn(() => of({ id: 1 }));
    await expect(
      interceptor
        .intercept(context, { handle })
        .catch((e: AppException) => e.error.code),
    ).resolves.toBe('AUTH_UNAVAILABLE');
    await expect(
      interceptor
        .intercept(context, { handle })
        .catch((e: AppException) => e.getStatus()),
    ).resolves.toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(handle).not.toHaveBeenCalled();
  });

  it('a failed store after success still returns the response', async () => {
    let calls = 0;
    const { interceptor, context } = setup(() =>
      ++calls === 1 ? Promise.resolve(null) : Promise.reject(new Error('down')),
    );
    const out = await interceptor.intercept(context, {
      handle: () => of({ id: 1 }),
    });
    await expect(lastValueFrom(out)).resolves.toEqual({ id: 1 });
  });

  it('an error releases the claim (empty value) and is rethrown', async () => {
    const { interceptor, context, evalFn } = setup(() => Promise.resolve(null));
    const boom = new Error('boom');
    const out = await interceptor.intercept(context, {
      handle: () => throwError(() => boom),
    });
    await expect(lastValueFrom(out)).rejects.toBe(boom);
    expect(evalFn).toHaveBeenCalledTimes(2);
    expect(evalFn.mock.calls[1][5]).toBe('');
  });

  it('keeps the body sealed with the caller’s key, never as plain JSON', async () => {
    const { interceptor, context, evalFn } = setup(() => Promise.resolve(null));
    const out = await interceptor.intercept(context, {
      handle: () => of({ text: 'my private prayer' }),
    });
    await expect(lastValueFrom(out)).resolves.toEqual({
      text: 'my private prayer',
    });
    const stored = evalFn.mock.calls[1][5] as string;
    expect(stored).not.toContain('my private prayer');
    const record = parseRecord(stored);
    expect(record).toMatchObject({ state: 'done', status: 201 });
    expect(
      Buffer.from((record as { sealed: string }).sealed, 'base64').toString(),
    ).toBe('sealed:{"text":"my private prayer"}');
  });

  it('a body that can’t be sealed releases the claim (a retry runs again)', async () => {
    const { interceptor, context, evalFn } = setup(() => Promise.resolve(null));
    const crypto = (interceptor as unknown as { crypto: CryptoService })
      .crypto as unknown as { encryptFor: jest.Mock };
    crypto.encryptFor.mockRejectedValueOnce(new Error('no key'));
    const out = await interceptor.intercept(context, {
      handle: () => of({ id: 1 }),
    });
    await expect(lastValueFrom(out)).resolves.toEqual({ id: 1 });
    expect(evalFn.mock.calls[1][5]).toBe('');
  });

  // block 6.4 (H3): small records only, and a cap per user
  it('a body over 8 KB keeps only status and hash; a replay answers the status and no body', async () => {
    const { interceptor, context, evalFn } = setup(() => Promise.resolve(null));
    const big = { text: 'x'.repeat(IDEMPOTENCY_MAX_BODY_BYTES) };
    const out = await interceptor.intercept(context, { handle: () => of(big) });
    await expect(lastValueFrom(out)).resolves.toEqual(big);
    const stored = evalFn.mock.calls[1][5] as string;
    expect(stored.length).toBeLessThan(400);
    expect(stored).not.toContain('xxxx');
    const record = parseRecord(stored);
    expect(record).toMatchObject({ state: 'done', status: 201, omitted: true });

    const replay = setup(() => Promise.resolve(stored));
    const res = (
      replay.context.switchToHttp() as unknown as {
        getResponse: () => { status: jest.Mock; setHeader: jest.Mock };
      }
    ).getResponse();
    const handle = jest.fn(() => of(big));
    const again = await replay.interceptor.intercept(replay.context, {
      handle,
    });
    await expect(lastValueFrom(again)).resolves.toBeNull();
    expect(handle).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.setHeader).toHaveBeenCalledWith(
      IDEMPOTENT_BODY_HEADER,
      'omitted',
    );
    expect(res.setHeader).toHaveBeenCalledWith('Idempotent-Replayed', 'true');
  });

  it('a body at the limit is still kept sealed', async () => {
    const { interceptor, context, evalFn } = setup(() => Promise.resolve(null));
    const body = 'y'.repeat(IDEMPOTENCY_MAX_BODY_BYTES - 2);
    expect(Buffer.byteLength(JSON.stringify(body))).toBe(
      IDEMPOTENCY_MAX_BODY_BYTES,
    );
    const out = await interceptor.intercept(context, {
      handle: () => of(body),
    });
    await lastValueFrom(out);
    expect(parseRecord(evalFn.mock.calls[1][5] as string)).toHaveProperty(
      'sealed',
    );
  });

  it('over the per-user record cap: 429 with Retry-After, and the handler never runs', async () => {
    const { interceptor, context } = setup(() => Promise.resolve(3600));
    const res = (
      context.switchToHttp() as unknown as {
        getResponse: () => { setHeader: jest.Mock };
      }
    ).getResponse();
    const handle = jest.fn(() => of({ id: 1 }));
    await expect(
      interceptor
        .intercept(context, { handle })
        .catch((e: AppException) => [e.getStatus(), e.error.code]),
    ).resolves.toEqual([429, 'RATE_LIMITED']);
    expect(handle).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '3600');
  });

  it('passes the user’s count key and the cap to the claim', async () => {
    const { interceptor, context, evalFn } = setup(() => Promise.resolve(null));
    await lastValueFrom(
      await interceptor.intercept(context, { handle: () => of(1) }),
    );
    const claim = evalFn.mock.calls[0];
    expect(claim[1]).toBe(2);
    expect(claim[3]).toBe('idempotency-count:u1');
    expect(claim[6]).toBe(IDEMPOTENCY_USER_MAX_RECORDS);
  });

  it('refuses a route without a signed-in user', async () => {
    const { interceptor, context, req } = setup(() => Promise.resolve(null));
    (req as { auth?: unknown }).auth = undefined;
    await expect(
      interceptor.intercept(context, { handle: () => of(1) }),
    ).rejects.toThrow(/signed-in/);
  });
});
