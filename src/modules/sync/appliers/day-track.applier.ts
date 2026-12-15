import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localDateFromDb, localDateToDb } from '../../../common/utils/dates';
import { Track } from '../../../generated/prisma/client';
import { checkDayFor } from '../date-rules';
import {
  TRACK_FROM_DB,
  TRACK_TO_DB,
  clientIdField,
  localDateField,
  timeField,
  trackField,
} from '../dto/fields';
import {
  APPLIED,
  type SyncApplier,
  iso,
  registerApplier,
  reject,
} from './applier';

/**
 * A track done on a day: `{ id?, localDate: "2026-12-13", track: "prayer", doneAt? }`.
 * The app keeps these as `progress.done: { "2026-12-13": ["bible", "prayer"] }`.
 *
 * Add-only: one row per user, day and track. A day and track already there is applied with
 * nothing to do (whatever its date). A new one must be inside the date window (backend.md §4).
 *
 * Prayer is ticked by a finished `prayerSession` (counting rule 1, backend.md §5), as in the
 * app, where only "Amen" on the prayer timer ticks it. So a pushed prayer tick is applied when
 * that day's tick is already there (the session came first, which is the app's order) and
 * otherwise refused with `PRAYER_NEEDS_SESSION`; the session, when it arrives, ticks the day.
 *
 * During the first sign-in upload (`ctx.importing`, block 3.5) the date window is replaced by
 * the import rules and a Prayer tick is taken without a session (the app's older history has
 * ticks with no sessions behind them).
 */
export const dayTrackChangeSchema = z.object({
  type: z.literal('dayTrack'),
  op: z.literal('upsert'),
  data: z.object({
    /** Optional: the app has no ids for these; the server makes one. */
    id: clientIdField.optional(),
    localDate: localDateField,
    track: trackField,
    /** When it was done; defaults to the time of the push. */
    doneAt: timeField.optional(),
  }),
});
export type DayTrackChange = z.output<typeof dayTrackChangeSchema>;

export const dayTrackApplier: SyncApplier<DayTrackChange> = {
  type: 'dayTrack',
  table: 'DayTrack',
  schema: dayTrackChangeSchema,
  key: ({ data }) => `${data.localDate}:${data.track}`,

  async apply(ctx, { data }) {
    const { tx, userId, now } = ctx;
    const localDate = localDateToDb(data.localDate);
    const track = TRACK_TO_DB[data.track];
    const existing = await tx.dayTrack.findUnique({
      where: { userId_localDate_track: { userId, localDate, track } },
      select: { id: true },
    });
    if (existing) return APPLIED;

    const date = checkDayFor(ctx, data.localDate);
    if (!date.ok) return reject(date.reason);
    // The first sign-in upload takes the phone's past Prayer ticks as they are: older app
    // versions kept ticks without sessions (block 3.5).
    if (track === Track.PRAYER && !ctx.importing) {
      return reject('PRAYER_NEEDS_SESSION');
    }

    const id = data.id ?? randomUUID();
    // The id is someone else's row (another user's, or another day's).
    if (
      data.id &&
      (await tx.dayTrack.findUnique({ where: { id }, select: { id: true } }))
    ) {
      return reject('ID_TAKEN');
    }
    await tx.dayTrack.create({
      data: { id, userId, localDate, track, doneAt: data.doneAt ?? now },
    });
    ctx.boardChanged?.();
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.dayTrack.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'dayTrack',
        op: 'upsert',
        data: {
          id: row.id,
          localDate: localDateFromDb(row.localDate),
          track: TRACK_FROM_DB[row.track],
          doneAt: iso(row.doneAt),
        },
      },
    }));
  },
};

export const dayTrack = registerApplier(dayTrackApplier);
