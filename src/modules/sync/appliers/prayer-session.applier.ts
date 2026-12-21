import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  type LocalDate,
  localDateFromDb,
  localDateToDb,
} from '../../../common/utils/dates';
import type { UserKey } from '../../../common/crypto/user-key';
import { Track } from '../../../generated/prisma/client';
import { checkDayFor, checkImportedLocalDate } from '../date-rules';
import {
  clientIdField,
  localDateField,
  textField,
  timeField,
} from '../dto/fields';
import {
  APPLIED,
  type ApplyContext,
  type SyncApplier,
  iso,
  isoOrNull,
  registerApplier,
  reject,
} from './applier';
import {
  TEXT_CONTEXT,
  openOptional,
  openRows,
  sealOptional,
} from './private-text';

export const MAX_SESSION_NOTE = 5000;
export const MAX_SESSION_POINTS = 200;

// prayer session: written once, only finishing it changes it; ticks prayer (rule 1)
export const prayerSessionChangeSchema = z.object({
  type: z.literal('prayerSession'),
  op: z.literal('upsert'),
  data: z.object({
    id: clientIdField,
    date: localDateField,
    minutes: z.number().int().min(0).max(1440),
    points: z.number().int().min(0).max(1000),
    note: textField(MAX_SESSION_NOTE).default(''),
    pointIds: z.array(clientIdField).max(MAX_SESSION_POINTS).optional(),
    startedAt: timeField.optional(),
    // Required: when "Amen" was tapped, or null while the session is still going.
    finishedAt: timeField.nullable(),
  }),
});
export type PrayerSessionChange = z.output<typeof prayerSessionChangeSchema>;
type SessionData = PrayerSessionChange['data'];

export const prayerSessionApplier: SyncApplier<PrayerSessionChange> = {
  type: 'prayerSession',
  table: 'PrayerSession',
  schema: prayerSessionChangeSchema,
  key: ({ data }) => data.id,

  async apply(ctx, { data }) {
    const { tx, userId, today, userKey } = ctx;
    const where = { userId_id: { userId, id: data.id } };
    const existing = await tx.prayerSession.findUnique({
      where,
      select: { localDate: true, finishedAt: true },
    });

    if (!existing) {
      const date = checkImportedLocalDate(data.date, today);
      if (!date.ok) return reject(date.reason);
      if (ctx.reserveRow && !(await ctx.reserveRow('prayerSession'))) {
        return reject('SYNC_LIMIT_REACHED');
      }
      const key = await userKey();
      await tx.prayerSession.create({
        data: {
          id: data.id,
          userId,
          localDate: localDateToDb(data.date),
          startedAt: data.startedAt ?? startOf(data, ctx.now),
          ...sessionFields(data, key),
          points: { create: await pointLinks(ctx, data) },
        },
      });
      if (data.finishedAt) {
        await tickPrayer(ctx, data.date, data.finishedAt);
        ctx.boardChanged?.(); // a board shows today's prayed minutes
      }
      return APPLIED;
    }

    const day = localDateFromDb(existing.localDate);
    if (existing.finishedAt) {
      // Already finished: nothing to change; make sure its tick is there.
      await tickPrayer(ctx, day, existing.finishedAt);
      return APPLIED;
    }
    if (!data.finishedAt) return APPLIED;
    const key = await userKey();
    await tx.prayerSession.update({
      where,
      data: {
        ...sessionFields(data, key),
        points: { deleteMany: {}, create: await pointLinks(ctx, data) },
      },
    });
    await tickPrayer(ctx, day, data.finishedAt);
    ctx.boardChanged?.(); // a board shows today's prayed minutes
    return APPLIED;
  },

  async load(tx, userId, revs, userKey) {
    const rows = await tx.prayerSession.findMany({
      where: { userId, rev: { in: revs } },
      include: { points: { select: { pointId: true } } },
    });
    return openRows(
      'prayerSession',
      rows,
      (row) => row.id,
      userKey,
      (row, key) => ({
        rev: row.rev,
        change: {
          type: 'prayerSession',
          op: 'upsert',
          data: {
            id: row.id,
            date: localDateFromDb(row.localDate),
            minutes: row.minutes,
            points: row.pointCount,
            note:
              openOptional(key, row.noteEnc, TEXT_CONTEXT.prayerSessionNote) ??
              '',
            pointIds: row.points.map((p) => p.pointId),
            startedAt: iso(row.startedAt),
            finishedAt: isoOrNull(row.finishedAt),
          },
        },
      }),
    );
  },
};

// No start time sent: `minutes` before it finished (or before now).
function startOf(data: SessionData, now: Date): Date {
  const end = data.finishedAt ?? now;
  return new Date(end.getTime() - data.minutes * 60_000);
}

function sessionFields(data: SessionData, key: UserKey) {
  return {
    minutes: data.minutes,
    pointCount: data.points,
    noteEnc: sealOptional(key, data.note, TEXT_CONTEXT.prayerSessionNote),
    finishedAt: data.finishedAt,
  };
}

// The session's links to the user's prayer points the server has (tombstones included).
async function pointLinks(
  { tx, userId }: ApplyContext,
  data: SessionData,
): Promise<{ pointId: string }[]> {
  const ids = [...new Set(data.pointIds ?? [])];
  const known = ids.length
    ? await tx.prayerPoint.findMany({
        where: { userId, id: { in: ids } },
        select: { id: true },
      })
    : [];
  return known.map((p) => ({ pointId: p.id }));
}

// counting rule 1: a finished session ticks prayer, inside the date window only
export async function tickPrayer(
  ctx: ApplyContext,
  day: LocalDate,
  finishedAt: Date,
): Promise<void> {
  const { tx, userId } = ctx;
  if (!checkDayFor(ctx, day).ok) return;
  const localDate = localDateToDb(day);
  const where = {
    userId_localDate_track: { userId, localDate, track: Track.PRAYER },
  };
  if (await tx.dayTrack.findUnique({ where, select: { id: true } })) return;
  await tx.dayTrack.create({
    data: {
      id: randomUUID(),
      userId,
      localDate,
      track: Track.PRAYER,
      doneAt: finishedAt,
    },
  });
  ctx.boardChanged?.();
}

export const prayerSession = registerApplier(prayerSessionApplier);
