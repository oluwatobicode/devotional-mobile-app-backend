import { HttpStatus } from '@nestjs/common';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import { sha256 } from '../utils/token';

// Metadata set by @Idempotent().
export const IDEMPOTENT_KEY = 'idempotent';

export interface IdempotentOptions {
  // whether the Idempotency-Key header is required (default true)
  required?: boolean;
}

// The request header. Express lower-cases header names.
export const IDEMPOTENCY_HEADER = 'idempotency-key';
// Set on a response that was replayed from the store rather than run again.
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

// How long the first response is kept and replayed.
export const IDEMPOTENCY_TTL_SEC = 24 * 60 * 60;
// claim lifetime, so a dead server frees the key
export const IDEMPOTENCY_LOCK_SEC = 60;
// bodies up to this many bytes (JSON) are kept for replay; bigger ones only status + hash
export const IDEMPOTENCY_MAX_BODY_BYTES = 8 * 1024;
// live records per user in the 24 h window; over it the request is 429 (Redis stays small)
export const IDEMPOTENCY_USER_MAX_RECORDS = 500;
// set on a replay whose body was too big to keep: the action is done, refetch it
export const IDEMPOTENT_BODY_HEADER = 'Idempotent-Body';
export const IDEMPOTENT_BODY_OMITTED = 'omitted';

// redis key counting a user's records in the current 24 h window
export const idempotencyCountKey = (userId: string): string =>
  `idempotency-count:${userId}`;

// 8–128 of `A–Z a–z 0–9 _ -`: a UUID (with or without dashes) fits.
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

// redis key: idempotency:{userId}:{route hash}:{key}
export function idempotencyRedisKey(
  userId: string,
  method: string,
  path: string,
  key: string,
): string {
  const route = sha256(`${method.toUpperCase()} ${path}`).slice(0, 32);
  return `idempotency:${userId}:${route}:${key}`;
}

// key scope: route pattern with params, so case and trailing slash don't split it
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

// read and check the Idempotency-Key header; 400 if required and missing or bad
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

// hash of body and query with sorted keys
export function requestFingerprint(body: unknown, query: unknown): string {
  return sha256(canonicalJson({ body: body ?? null, query: query ?? null }));
}

// JSON with object keys sorted at every level; `undefined` values dropped.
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

// kept responses can hold private text, so they're encrypted
export const IDEMPOTENCY_BODY_CONTEXT = 'idempotency.response';

// What is kept in Redis under the key.
export type IdempotencyRecord =
  | { state: 'pending'; fingerprint: string; claim: string }
  | {
      state: 'done';
      fingerprint: string;
      status: number;
      // The response body as JSON, encrypted with the caller's key (base64).
      sealed: string;
    }
  | {
      state: 'done';
      fingerprint: string;
      status: number;
      // body over IDEMPOTENCY_MAX_BODY_BYTES: not kept, only its hash
      omitted: true;
      bodyHash: string;
    };

export function parseRecord(raw: string): IdempotencyRecord | null {
  try {
    const record = JSON.parse(raw) as IdempotencyRecord;
    return record &&
      (record.state === 'pending' ||
        (record.state === 'done' &&
          ('sealed' in record
            ? typeof record.sealed === 'string'
            : record.omitted === true))) &&
      typeof record.fingerprint === 'string'
      ? record
      : null;
  } catch {
    return null;
  }
}
