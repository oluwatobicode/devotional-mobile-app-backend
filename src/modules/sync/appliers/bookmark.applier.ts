import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chapterRefCheck, timeField, verseRefShape } from '../dto/fields';
import { incomingWins } from '../merge';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

/**
 * A bookmarked verse, as the app's `Bookmark`: `{ book, chapter, verse, at }` (when it was
 * bookmarked, or removed). Removing it is `op: "delete"` with the verse and `at`.
 *
 * One row per user and verse; the latest `at` wins, with tombstones, as for highlights.
 * The table has no `updatedAt`: a live row's version is `createdAt` (set again when a
 * removed bookmark is added back), a tombstone's is `deletedAt`.
 */
const verse = z
  .object({ ...verseRefShape, at: timeField })
  .superRefine(chapterRefCheck);
export const bookmarkChangeSchema = z.object({
  type: z.literal('bookmark'),
  op: z.enum(['upsert', 'delete']),
  data: verse,
});
export type BookmarkChange = z.output<typeof bookmarkChangeSchema>;

export const bookmarkApplier: SyncApplier<BookmarkChange> = {
  type: 'bookmark',
  table: 'Bookmark',
  schema: bookmarkChangeSchema,
  key: ({ data }) => `${data.book}.${data.chapter}.${data.verse}`,

  async apply({ tx, userId, now }, change) {
    const { book, chapter, verse, at } = change.data;
    const deleting = change.op === 'delete';
    const where = {
      userId_book_chapter_verse: { userId, book, chapter, verse },
    };
    const existing = await tx.bookmark.findUnique({ where });

    if (!existing) {
      await tx.bookmark.create({
        data: {
          id: randomUUID(),
          userId,
          book,
          chapter,
          verse,
          createdAt: at,
          deletedAt: deleting ? at : null,
          tombstonedAt: deleting ? now : null,
        },
      });
      return APPLIED;
    }

    const wins = incomingWins(
      { at, deleted: deleting },
      {
        at: existing.deletedAt ?? existing.createdAt,
        deleted: !!existing.deletedAt,
      },
    );
    if (!wins) return APPLIED;
    await tx.bookmark.update({
      where,
      data: deleting
        ? { deletedAt: at, tombstonedAt: now }
        : { createdAt: at, deletedAt: null, tombstonedAt: null },
    });
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.bookmark.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'bookmark',
        op: row.deletedAt ? 'delete' : 'upsert',
        data: {
          book: row.book,
          chapter: row.chapter,
          verse: row.verse,
          at: iso(row.deletedAt ?? row.createdAt),
        },
      },
    }));
  },
};

export const bookmark = registerApplier(bookmarkApplier);
