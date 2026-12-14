import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localDateFromDb, localDateToDb } from '../../../common/utils/dates';
import { checkDayFor } from '../date-rules';
import { clientIdField, localDateField } from '../dto/fields';
import { canAddGraceDay } from '../streak';
import { APPLIED, type SyncApplier, registerApplier, reject } from './applier';

/**
 * A missed day covered by a grace day: `{ id?, localDate: "2026-12-12" }` (the day it covers).
 * The app keeps these as `progress.graceUsed: ["2026-12-12"]`.
 *
 * Add-only. A day already covered is applied with nothing to do. A new one must be inside the
 * date window and within the monthly limit, counted as the app counts it (`canAddGraceDay`:
 * at most 2 covered days in the month the grace day is spent in, the day after the day it covers).
 * During the first sign-in upload the import date rules replace the window; the monthly limit
 * still applies, and the push applies grace days in date order (sync.service.ts).
 */
export const graceDayChangeSchema = z.object({
  type: z.literal('graceDay'),
  op: z.literal('upsert'),
  data: z.object({
    id: clientIdField.optional(),
    localDate: localDateField,
  }),
});
export type GraceDayChange = z.output<typeof graceDayChangeSchema>;

export const graceDayApplier: SyncApplier<GraceDayChange> = {
  type: 'graceDay',
  table: 'GraceDay',
  schema: graceDayChangeSchema,
  key: ({ data }) => data.localDate,

  async apply(ctx, { data }) {
    const { tx, userId } = ctx;
    const rows = await tx.graceDay.findMany({
      where: { userId },
      select: { localDate: true },
    });
    const used = rows.map((r) => localDateFromDb(r.localDate));
    if (used.includes(data.localDate)) return APPLIED;

    const date = checkDayFor(ctx, data.localDate);
    if (!date.ok) return reject(date.reason);
    if (!canAddGraceDay(used, data.localDate)) {
      return reject('GRACE_DAY_LIMIT');
    }

    const id = data.id ?? randomUUID();
    if (
      data.id &&
      (await tx.graceDay.findUnique({ where: { id }, select: { id: true } }))
    ) {
      return reject('ID_TAKEN');
    }
    await tx.graceDay.create({
      data: { id, userId, localDate: localDateToDb(data.localDate) },
    });
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.graceDay.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'graceDay',
        op: 'upsert',
        data: { id: row.id, localDate: localDateFromDb(row.localDate) },
      },
    }));
  },
};

export const graceDay = registerApplier(graceDayApplier);
