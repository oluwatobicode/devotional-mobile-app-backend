import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { type Bytes, DecryptionError } from '../../common/crypto/aes-gcm';
import type { CryptoService } from '../../common/crypto/crypto.service';
import { AppException } from '../../common/errors/app.exception';
import type { UserKey } from '../../common/crypto/user-key';
import {
  decodeInboxCursor,
  encodeInboxCursor,
} from '../notifications/dto/inbox.dto';

/**
 * Text members share with their circle (block 4.8, backend.md §7): testimonies and prayer
 * requests. Each is encrypted with the **author's** data key, under its own context (part of
 * the AAD, so a ciphertext moved to another column doesn't decrypt). The server decrypts in
 * memory only to show it to members of that circle. Never rename a context without migrating
 * the data.
 *
 * PRIVACY: nothing here logs text. A row that can't be decrypted is logged by kind, id and
 * error class only, and left out of the list.
 */
export const SHARED_TEXT_CONTEXT = {
  testimonyAnswered: 'circleTestimony.answered',
  testimonyText: 'circleTestimony.text',
  requestText: 'circleRequest.text',
} as const;
export type SharedTextContext =
  (typeof SHARED_TEXT_CONTEXT)[keyof typeof SHARED_TEXT_CONTEXT];

export const sealShared = (
  key: UserKey,
  text: string,
  context: SharedTextContext,
): Bytes => key.encrypt(text, context);

export const openShared = (
  key: UserKey,
  data: Uint8Array,
  context: SharedTextContext,
): string => key.decrypt(data, context);

const logger = new Logger('CircleText');

/**
 * Turns rows written by several authors into views, loading each author's key once. A row
 * whose author key or ciphertext fails (wrong key, tampered, corrupt) is **left out** and
 * logged by id and error class, never its content: showing it with empty text would look
 * like the author wrote nothing.
 */
export async function openByAuthor<R extends { id: string; userId: string }, V>(
  kind: string,
  rows: readonly R[],
  crypto: CryptoService,
  toView: (row: R, key: UserKey) => V,
): Promise<V[]> {
  const keys = new Map<string, Promise<UserKey | Error>>();
  const keyOf = (userId: string) => {
    let key = keys.get(userId);
    if (!key) {
      key = crypto
        .forUser(userId)
        .catch((err: unknown) =>
          err instanceof Error ? err : new Error('unknown error'),
        );
      keys.set(userId, key);
    }
    return key;
  };
  const leaveOut = (row: R, err: Error) =>
    logger.error(`Left ${kind} ${row.id} out of a list: ${err.name}`);

  const out: V[] = [];
  for (const row of rows) {
    const key = await keyOf(row.userId);
    if (key instanceof Error) {
      // The author's key doesn't unwrap, or the account went while we read: skip their rows.
      // Anything else (the database is down) fails the request.
      if (!(key instanceof DecryptionError || key instanceof AppException)) {
        throw key;
      }
      leaveOut(row, key);
      continue;
    }
    try {
      out.push(toView(row, key));
    } catch (err) {
      if (!(err instanceof DecryptionError)) throw err;
      leaveOut(row, err);
    }
  }
  return out;
}

// ─── Pagination ──

/** Items per page of the testimony and request lists. */
export const SHARED_PAGE_DEFAULT = 20;
export const SHARED_PAGE_MAX = 50;
/** How many of each the circle response carries. */
export const CIRCLE_WALL_PREVIEW = 20;

const CURSOR_MESSAGE = 'That page link has expired. Please refresh.';

/** Where a page ends: the last row's `createdAt` and `id` (newest first, id breaks ties). */
export interface SharedCursor {
  createdAt: Date;
  id: string;
}

/** Opaque to the app (base64url of `{ t, i }`, the inbox's format). */
export const encodeSharedCursor = (cursor: SharedCursor): string =>
  encodeInboxCursor(cursor);

/** `?cursor=…&limit=…` of the testimony and request lists. Unknown keys are dropped. */
export const sharedPageQuerySchema = z.object({
  cursor: z
    .string()
    .max(200, CURSOR_MESSAGE)
    .transform((raw, ctx) => {
      const cursor = decodeInboxCursor(raw);
      if (!cursor) {
        ctx.addIssue({ code: 'custom', message: CURSOR_MESSAGE });
        return z.NEVER;
      }
      return cursor;
    })
    .optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1, `Ask for 1 to ${SHARED_PAGE_MAX} items.`)
    .max(SHARED_PAGE_MAX, `Ask for 1 to ${SHARED_PAGE_MAX} items.`)
    .default(SHARED_PAGE_DEFAULT),
});
export type SharedPageQuery = z.output<typeof sharedPageQuerySchema>;

/** The `where` for rows older than the cursor (newest first). */
export const olderThan = (cursor: SharedCursor | undefined) =>
  cursor
    ? {
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      }
    : {};

/** Splits `limit + 1` rows into a page and the next cursor. */
export function pageOf<R extends { createdAt: Date; id: string }>(
  rows: readonly R[],
  limit: number,
): { rows: R[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor:
      rows.length > limit && last
        ? encodeSharedCursor({ createdAt: last.createdAt, id: last.id })
        : null,
  };
}

/** Any UUID (row ids are `uuid()`); anything else can't be a testimony or request. */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
