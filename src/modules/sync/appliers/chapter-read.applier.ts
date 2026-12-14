import { z } from 'zod';
import { chapterRefCheck, chapterRefShape, timeField } from '../dto/fields';
import { earliest, latest, sameTime } from '../merge';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

/**
 * A chapter marked read: `{ book: "JHN", chapter: 3, firstReadAt?, lastReadAt? }`.
 * The app keeps these as `bible.read: { "JHN": [1, 2, 3] }` (no times; either defaults to the
 * other, then to the time of the push).
 *
 * Add-only: once read, always read. Reading again only moves `firstReadAt` earlier or
 * `lastReadAt` later; the same times again change nothing.
 */
export const chapterReadChangeSchema = z.object({
  type: z.literal('chapterRead'),
  op: z.literal('upsert'),
  data: z
    .object({
      ...chapterRefShape,
      firstReadAt: timeField.optional(),
      lastReadAt: timeField.optional(),
    })
    .superRefine(chapterRefCheck),
});
export type ChapterReadChange = z.output<typeof chapterReadChangeSchema>;

export const chapterReadApplier: SyncApplier<ChapterReadChange> = {
  type: 'chapterRead',
  table: 'ChapterRead',
  schema: chapterReadChangeSchema,
  key: ({ data }) => `${data.book}.${data.chapter}`,

  async apply({ tx, userId, now }, { data }) {
    const { book, chapter } = data;
    const first = data.firstReadAt ?? data.lastReadAt ?? now;
    const last = data.lastReadAt ?? data.firstReadAt ?? now;
    const where = { userId_book_chapter: { userId, book, chapter } };
    const existing = await tx.chapterRead.findUnique({ where });
    if (!existing) {
      await tx.chapterRead.create({
        data: {
          userId,
          book,
          chapter,
          firstReadAt: earliest(first, last) ?? now,
          lastReadAt: latest(first, last) ?? now,
        },
      });
      return APPLIED;
    }
    // No times sent (the app's `bible.read` has none): the chapter is already read, and a
    // retried push must not move `lastReadAt` to the new push's time (and bump `rev`).
    if (!data.firstReadAt && !data.lastReadAt) return APPLIED;
    const firstReadAt = earliest(existing.firstReadAt, first)!;
    const lastReadAt = latest(existing.lastReadAt, last)!;
    if (
      !sameTime(firstReadAt, existing.firstReadAt) ||
      !sameTime(lastReadAt, existing.lastReadAt)
    ) {
      await tx.chapterRead.update({
        where,
        data: { firstReadAt, lastReadAt },
      });
    }
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.chapterRead.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'chapterRead',
        op: 'upsert',
        data: {
          book: row.book,
          chapter: row.chapter,
          firstReadAt: iso(row.firstReadAt),
          lastReadAt: iso(row.lastReadAt),
        },
      },
    }));
  },
};

export const chapterRead = registerApplier(chapterReadApplier);
