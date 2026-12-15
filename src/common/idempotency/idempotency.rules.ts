import { HttpStatus } from '@nestjs/common';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import { sha256 } from '../utils/token';

/** Metadata set by @Idempotent(). */
export const IDEMPOTENT_KEY = 'idempotent';

export interface IdempotentOptions {
  /**
   * Whether the `Idempotency-Key` header must be sent (default true: a
   * request without it is 400 IDEMPOTENCY_KEY_INVALID). With false, a
   * request without it just runs, unprotected.
   */
  required?: boolean;
}

/** The request header. Express lower-cases header names. */
export const IDEMPOTENCY_HEADER = 'idempotency-key';
/** Set on a response that was replayed from the store rather than run again. */
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

/** How long the first response is kept and replayed. */
export const IDEMPOTENCY_TTL_SEC = 24 * 60 * 60;
/**
 * How long a claim lasts while the first request runs. If the server dies
 * mid-request the key frees itself after this, instead of answering
 * REQUEST_IN_PROGRESS for a day.
 */
export const IDEMPOTENCY_LOCK_SEC = 60;

/** 8–128 of `A–Z a–z 0–9 _ -`: a UUID (with or without dashes) fits. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * `idempotency:{userId}:{route}:{key}`. The route is a hash of the method
 * and the route's canonical path (`canonicalRoutePath`: `/circles/A/nudges`
 * and `/circles/B/nudges` differ, `/circles`, `/circles/` and `/Circles` don't);
 * the user id keeps two people's keys apart.
 */
export function idempotencyRedisKey(
  userId: string,
  method: string,
  path: string,
  key: string,
): string {
  const route = sha256(`${method.toUpperCase()} ${path}`).slice(0, 32);
  return `idempotency:${userId}:${route}:${key}`;
}

/**
 * The path a key is scoped to: the matched route's pattern with its params
 * filled in (`/v1/circles/:id/nudges` + `{ id }` → `/v1/circles/<id>/nudges`).
 * Express matches paths case-insensitively and ignores a trailing slash, so
 * `/v1/circles/`, `/v1/Circles` and `/v1/circles` reach one handler; they must
 * share one record too, or a retry spelled differently runs again. For the
 * spelling the app sends this is exactly the request path, so records kept
 * before (keyed on `req.path`) still replay.
 *
 * Params keep their case (ids are case-sensitive). Without a plain string
 * pattern (no route matched, or a wildcard / optional segment) it falls back
 * to the request path without a trailing slash.
 */
export function canonicalRoutePath(
  routePath: unknown,
  params: Record<string, unknown> | undefined,
  requestPath: string,
): string {
  if (typeof routePath === 'string' && !/[*{}()?]/.test(routePath)) {
    let complete = true;
    const filled = routePath.replace(/:(\w+)/g, (_m, name: string) => {
      const value = params?.[name];
      if (typeof value !== 'string') {
        complete = false;
        return '';
      }
      return encodeURIComponent(value);
    });
    if (complete) return stripTrailingSlash(filled);
  }
  return stripTrailingSlash(requestPath);
}

const stripTrailingSlash = (path: string) =>
  path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;

/**
 * The `Idempotency-Key` header, checked. Returns null when it is absent and
 * not required; throws 400 IDEMPOTENCY_KEY_INVALID when it is required and
 * absent, or present but malformed (a repeated header arrives joined with
 * ", " and so is malformed too).
 */
export function readIdempotencyKey(
  header: string | string[] | undefined,
  required: boolean,
): string | null {
  if (header === undefined || header === '') {
    if (!required) return null;
    throw invalidKey();
  }
  if (typeof header !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(header)) {
    throw invalidKey();
  }
  return header;
}

const invalidKey = () =>
  new AppException(HttpStatus.BAD_REQUEST, ERROR.IDEMPOTENCY_KEY_INVALID);

/**
 * What the request asked for: a hash of its body and query, with object
 * keys sorted, so the same request in a different key order matches and a
 * different request never does.
 */
export function requestFingerprint(body: unknown, query: unknown): string {
  return sha256(canonicalJson({ body: body ?? null, query: query ?? null }));
}

/** JSON with object keys sorted at every level; `undefined` values dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * The encryption context of a kept response. Responses can carry private text (a
 * testimony, a circle's requests), so the body is kept encrypted with the caller's data
 * key, like everything else the server stores of what people write (backend.md §7).
 */
export const IDEMPOTENCY_BODY_CONTEXT = 'idempotency.response';

/** What is kept in Redis under the key. */
export type IdempotencyRecord =
  | { state: 'pending'; fingerprint: string; claim: string }
  | {
      state: 'done';
      fingerprint: string;
      status: number;
      /** The response body as JSON, encrypted with the caller's key (base64). */
      sealed: string;
    };

export function parseRecord(raw: string): IdempotencyRecord | null {
  try {
    const record = JSON.parse(raw) as IdempotencyRecord;
    return record &&
      (record.state === 'pending' ||
        (record.state === 'done' && typeof record.sealed === 'string')) &&
      typeof record.fingerprint === 'string'
      ? record
      : null;
  } catch {
    return null;
  }
}
