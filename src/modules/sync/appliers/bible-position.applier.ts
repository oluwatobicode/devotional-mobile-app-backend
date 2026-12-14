import { z } from 'zod';
import { chapterRefCheck, chapterRefShape, timeField } from '../dto/fields';
import { incomingWins } from '../merge';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

/**
 * Where "Continue reading" opens: `{ book: "GEN", chapter: 3, updatedAt }`.
 * The app keeps this as `bible.current: { book, chapter }`.
 *
 * One row per user; the latest `updatedAt` wins.
 */
export const biblePositionChangeSchema = z.object({
  type: z.literal('biblePosition'),
  op: z.literal('upsert'),
  data: z
    .object({ ...chapterRefShape, updatedAt: timeField })
    .superRefine(chapterRefCheck),
});
export type BiblePositionChange = z.output<typeof biblePositionChangeSchema>;

export const biblePositionApplier: SyncApplier<BiblePositionChange> = {
  type: 'biblePosition',
  table: 'BiblePosition',
  schema: biblePositionChangeSchema,
  key: () => 'biblePosition',

  async apply({ tx, userId }, { data }) {
    const { book, chapter, updatedAt } = data;
    const existing = await tx.biblePosition.findUnique({ where: { userId } });
    if (!existing) {
      await tx.biblePosition.create({
        data: { userId, book, chapter, updatedAt },
      });
      return APPLIED;
    }
    if (
      incomingWins(
        { at: updatedAt, deleted: false },
        { at: existing.updatedAt, deleted: false },
      )
    ) {
      await tx.biblePosition.update({
        where: { userId },
        data: { book, chapter, updatedAt },
      });
    }
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.biblePosition.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'biblePosition',
        op: 'upsert',
        data: {
          book: row.book,
          chapter: row.chapter,
          updatedAt: iso(row.updatedAt),
        },
      },
    }));
  },
};

export const biblePosition = registerApplier(biblePositionApplier);
