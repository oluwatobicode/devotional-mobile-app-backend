import { z } from 'zod';
import { containsNul } from '../../../common/utils/no-nul';

// Items per page of the content lists (block 5.3).
export const ADMIN_PAGE_DEFAULT = 50;
export const ADMIN_PAGE_MAX = 100;

const CURSOR_MESSAGE = 'That page link has expired. Please refresh.';

// opaque page cursor: sort key and id as base64url json
export function encodeCursor(parts: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

// A `cursor` query field: decoded and checked with `shape`, else 400 VALIDATION_FAILED.
export function cursorField<T extends z.ZodType>(shape: T) {
  return z
    .string()
    .max(400, CURSOR_MESSAGE)
    .transform((raw, ctx): z.output<T> => {
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      } catch {
        decoded = undefined;
      }
      const parsed = shape.safeParse(decoded);
      // a NUL decoded from the cursor would reach postgres
      if (!parsed.success || containsNul(decoded)) {
        ctx.addIssue({ code: 'custom', message: CURSOR_MESSAGE });
        return z.NEVER;
      }
      return parsed.data;
    })
    .optional();
}

// `[ISO time, id]`: lists sorted newest first.
export const timeIdCursor = cursorField(
  z.tuple([z.iso.datetime(), z.string().min(1).max(200)]),
);

export const limitField = z.coerce
  .number()
  .int()
  .min(1, `Ask for 1 to ${ADMIN_PAGE_MAX} items.`)
  .max(ADMIN_PAGE_MAX, `Ask for 1 to ${ADMIN_PAGE_MAX} items.`)
  .default(ADMIN_PAGE_DEFAULT);

// `?hidden=true|false` (query strings are text).
export const booleanQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true');

// Search text: trimmed; blank counts as none.
export const searchField = z
  .string()
  .trim()
  .max(100, 'Search for up to 100 characters.')
  .transform((v) => v || undefined)
  .optional();

// cut limit + 1 rows to a page and build the next cursor
export function toPage<Row, Item>(
  rows: Row[],
  limit: number,
  view: (row: Row) => Item,
  cursorOf: (row: Row) => readonly (string | number)[],
): { items: Item[]; nextCursor: string | null } {
  const kept = rows.slice(0, limit);
  const last = kept[kept.length - 1];
  return {
    items: kept.map(view),
    nextCursor:
      rows.length > limit && last ? encodeCursor(cursorOf(last)) : null,
  };
}
