import { z } from 'zod';
import { timeField } from '../dto/fields';
import { incomingWins } from '../merge';
import {
  APPLIED,
  type SyncApplier,
  iso,
  registerApplier,
  reject,
} from './applier';

// plan progress: latest updatedAt wins; delete tombstones; plan must exist
const ref = {
  planId: z.string().regex(/^[a-z0-9-]{1,64}$/),
  updatedAt: timeField,
};
export const planProgressChangeSchema = z.discriminatedUnion('op', [
  z.object({
    type: z.literal('planProgress'),
    op: z.literal('upsert'),
    data: z.object({
      ...ref,
      startedAt: timeField,
      // Day numbers ticked off, from 1. Stored sorted, without repeats.
      done: z
        .array(z.number().int().min(1).max(366))
        .max(366)
        .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
      active: z.boolean().default(false),
    }),
  }),
  z.object({
    type: z.literal('planProgress'),
    op: z.literal('delete'),
    data: z.object(ref),
  }),
]);
export type PlanProgressChange = z.output<typeof planProgressChangeSchema>;

export const planProgressApplier: SyncApplier<PlanProgressChange> = {
  type: 'planProgress',
  table: 'PlanProgress',
  schema: planProgressChangeSchema,
  key: ({ data }) => data.planId,

  async apply({ tx, userId, now }, change) {
    const { planId, updatedAt } = change.data;
    const deleting = change.op === 'delete';
    const where = { userId_planId: { userId, planId } };
    const existing = await tx.planProgress.findUnique({
      where,
      select: { updatedAt: true, deletedAt: true },
    });

    if (!existing) {
      const plan = await tx.readingPlan.findUnique({
        where: { id: planId },
        select: { id: true },
      });
      if (!plan) return reject('UNKNOWN_PLAN');
    } else if (
      !incomingWins(
        { at: updatedAt, deleted: deleting },
        { at: existing.updatedAt, deleted: !!existing.deletedAt },
      )
    ) {
      return APPLIED;
    }

    // A tombstone keeps no progress; `startedAt` is required, so a new one takes the delete's time.
    const row =
      change.op === 'delete'
        ? {
            daysDone: [],
            active: false,
            updatedAt,
            deletedAt: updatedAt,
            tombstonedAt: now,
          }
        : {
            startedAt: change.data.startedAt,
            daysDone: change.data.done,
            active: change.data.active,
            updatedAt,
            deletedAt: null,
            tombstonedAt: null,
          };
    if (existing) {
      await tx.planProgress.update({ where, data: row });
    } else {
      await tx.planProgress.create({
        data: { userId, planId, startedAt: updatedAt, ...row },
      });
    }
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.planProgress.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: row.deletedAt
        ? {
            type: 'planProgress',
            op: 'delete',
            data: { planId: row.planId, updatedAt: iso(row.deletedAt) },
          }
        : {
            type: 'planProgress',
            op: 'upsert',
            data: {
              planId: row.planId,
              startedAt: iso(row.startedAt),
              done: row.daysDone,
              active: row.active,
              updatedAt: iso(row.updatedAt),
            },
          },
    }));
  },
};

export const planProgress = registerApplier(planProgressApplier);
