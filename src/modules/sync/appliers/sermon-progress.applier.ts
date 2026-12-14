import { z } from 'zod';
import { timeField } from '../dto/fields';
import { earliest, incomingWins, sameTime } from '../merge';
import {
  APPLIED,
  type SyncApplier,
  iso,
  isoOrNull,
  registerApplier,
  reject,
} from './applier';

/** Sermon ids are YouTube video ids. */
export const sermonIdField = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * How far into a sermon the user is: `{ sermonId, watchedAt?, positionSec?, updatedAt }`.
 * The app keeps these as `sermons.watched: { [id]: at }` and `sermons.positions: { [id]: seconds }`.
 *
 * Per row, the latest `updatedAt` wins for `positionSec`. `watchedAt` is add-only: the earliest
 * one is kept and it is never cleared (the app has no "unwatch", and keeps the first time), so
 * an older position from another phone can't undo "watched". The sermon must exist.
 */
export const sermonProgressChangeSchema = z.object({
  type: z.literal('sermonProgress'),
  op: z.literal('upsert'),
  data: z.object({
    sermonId: sermonIdField,
    watchedAt: timeField.nullish(),
    positionSec: z
      .number()
      .int()
      .min(0)
      .max(24 * 3600)
      .optional(),
    updatedAt: timeField,
  }),
});
export type SermonProgressChange = z.output<typeof sermonProgressChangeSchema>;

export const sermonProgressApplier: SyncApplier<SermonProgressChange> = {
  type: 'sermonProgress',
  table: 'SermonProgress',
  schema: sermonProgressChangeSchema,
  key: ({ data }) => data.sermonId,

  async apply({ tx, userId }, { data }) {
    const { sermonId, updatedAt } = data;
    const watched = data.watchedAt ?? null;
    const where = { userId_sermonId: { userId, sermonId } };
    const existing = await tx.sermonProgress.findUnique({ where });

    if (!existing) {
      const sermon = await tx.sermon.findUnique({
        where: { id: sermonId },
        select: { id: true },
      });
      if (!sermon) return reject('UNKNOWN_SERMON');
      await tx.sermonProgress.create({
        data: {
          userId,
          sermonId,
          watchedAt: watched,
          positionSec: data.positionSec ?? 0,
          updatedAt,
        },
      });
      return APPLIED;
    }

    const watchedAt = earliest(existing.watchedAt, watched);
    const newer = incomingWins(
      { at: updatedAt, deleted: false },
      { at: existing.updatedAt, deleted: false },
    );
    const positionSec = newer
      ? (data.positionSec ?? existing.positionSec)
      : existing.positionSec;
    if (
      !newer &&
      sameTime(watchedAt, existing.watchedAt) &&
      positionSec === existing.positionSec
    ) {
      return APPLIED;
    }
    await tx.sermonProgress.update({
      where,
      data: {
        watchedAt,
        positionSec,
        updatedAt: newer ? updatedAt : existing.updatedAt,
      },
    });
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.sermonProgress.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'sermonProgress',
        op: 'upsert',
        data: {
          sermonId: row.sermonId,
          watchedAt: isoOrNull(row.watchedAt),
          positionSec: row.positionSec,
          updatedAt: iso(row.updatedAt),
        },
      },
    }));
  },
};

export const sermonProgress = registerApplier(sermonProgressApplier);
