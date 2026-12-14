import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HighlightColor } from '../../../generated/prisma/client';
import {
  COLOR_FROM_DB,
  COLOR_TO_DB,
  chapterRefCheck,
  highlightColorField,
  timeField,
  verseRefShape,
} from '../dto/fields';
import { incomingWins } from '../merge';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

/**
 * A coloured verse, as the app's `Highlight`: `{ book, chapter, verse, color: "tint-green", at }`,
 * where `at` is when it was last coloured (or removed). Removing it is `op: "delete"` with the
 * verse and `at`. Highlights have no free text, so nothing here is encrypted.
 *
 * One row per user and verse; the latest `at` wins. A delete is a newer edit that leaves a
 * tombstone (`deletedAt`), so an older colour from another phone can't bring it back; a newer
 * one can. A delete for a verse the server hasn't seen still leaves a tombstone, for the same
 * reason.
 */
const verse = { ...verseRefShape, at: timeField };
export const highlightChangeSchema = z.discriminatedUnion('op', [
  z.object({
    type: z.literal('highlight'),
    op: z.literal('upsert'),
    data: z
      .object({ ...verse, color: highlightColorField })
      .superRefine(chapterRefCheck),
  }),
  z.object({
    type: z.literal('highlight'),
    op: z.literal('delete'),
    data: z.object(verse).superRefine(chapterRefCheck),
  }),
]);
export type HighlightChange = z.output<typeof highlightChangeSchema>;

/** A tombstone needs a colour (the column is required); it is never shown. */
const TOMBSTONE_COLOR = HighlightColor.TINT_PRAYER;

export const highlightApplier: SyncApplier<HighlightChange> = {
  type: 'highlight',
  table: 'Highlight',
  schema: highlightChangeSchema,
  key: ({ data }) => `${data.book}.${data.chapter}.${data.verse}`,

  async apply({ tx, userId, now }, change) {
    const { book, chapter, verse, at } = change.data;
    const deleting = change.op === 'delete';
    const where = {
      userId_book_chapter_verse: { userId, book, chapter, verse },
    };
    const existing = await tx.highlight.findUnique({ where });

    if (!existing) {
      await tx.highlight.create({
        data: {
          id: randomUUID(),
          userId,
          book,
          chapter,
          verse,
          color: deleting ? TOMBSTONE_COLOR : COLOR_TO_DB[change.data.color],
          createdAt: at,
          updatedAt: at,
          deletedAt: deleting ? at : null,
          tombstonedAt: deleting ? now : null,
        },
      });
      return APPLIED;
    }

    const wins = incomingWins(
      { at, deleted: deleting },
      { at: existing.updatedAt, deleted: !!existing.deletedAt },
    );
    if (!wins) return APPLIED;
    await tx.highlight.update({
      where,
      data: deleting
        ? { updatedAt: at, deletedAt: at, tombstonedAt: now }
        : {
            color: COLOR_TO_DB[change.data.color],
            updatedAt: at,
            deletedAt: null,
            tombstonedAt: null,
          },
    });
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.highlight.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => {
      const ref = { book: row.book, chapter: row.chapter, verse: row.verse };
      return {
        rev: row.rev,
        change: row.deletedAt
          ? {
              type: 'highlight',
              op: 'delete',
              data: { ...ref, at: iso(row.deletedAt) },
            }
          : {
              type: 'highlight',
              op: 'upsert',
              data: {
                ...ref,
                color: COLOR_FROM_DB[row.color],
                at: iso(row.updatedAt),
              },
            },
      };
    });
  },
};

export const highlight = registerApplier(highlightApplier);
