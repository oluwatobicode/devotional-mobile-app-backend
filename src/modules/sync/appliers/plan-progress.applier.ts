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

/**
 * Progress in a reading plan, as the app's `PlanProgress` plus the active flag:
 * `{ planId, startedAt, done: [1, 2, 3], active, updatedAt }`. The app keeps
 * `plans.started: { [planId]: { startedAt, done } }` and `plans.activeId`.
 *
 * Per row, the latest `updatedAt` wins (the whole row: restarting a plan clears `done`).
 * The plan must exist (plans are seeded from the app's reading-plans.json).
 */
export const planProgressChangeSchema = z.object({
  type: z.literal('planProgress'),
  op: z.literal('upsert'),
  data: z.object({
    planId: z.string().regex(/^[a-z0-9-]{1,64}$/),
    startedAt: timeField,
    /** Day numbers ticked off, from 1. Stored sorted, without repeats. */
    done: z
      .array(z.number().int().min(1).max(366))
      .max(366)
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    active: z.boolean().default(false),
    updatedAt: timeField,
  }),
});
export type PlanProgressChange = z.output<typeof planProgressChangeSchema>;

export const planProgressApplier: SyncApplier<PlanProgressChange> = {
  type: 'planProgress',
  table: 'PlanProgress',
  schema: planProgressChangeSchema,
  key: ({ data }) => data.planId,

  async apply({ tx, userId }, { data }) {
    const { planId, startedAt, done, active, updatedAt } = data;
    const where = { userId_planId: { userId, planId } };
    const existing = await tx.planProgress.findUnique({
      where,
      select: { updatedAt: true },
    });
    const row = { startedAt, daysDone: done, active, updatedAt };

    if (!existing) {
      const plan = await tx.readingPlan.findUnique({
        where: { id: planId },
        select: { id: true },
      });
      if (!plan) return reject('UNKNOWN_PLAN');
      await tx.planProgress.create({ data: { userId, planId, ...row } });
      return APPLIED;
    }
    if (
      incomingWins(
        { at: updatedAt, deleted: false },
        { at: existing.updatedAt, deleted: false },
      )
    ) {
      await tx.planProgress.update({ where, data: row });
    }
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.planProgress.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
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
