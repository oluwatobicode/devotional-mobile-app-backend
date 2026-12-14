import { z } from 'zod';
import { timeField } from '../dto/fields';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

/** Streak lengths that get a celebration screen (the app's `MILESTONES`). */
export const MILESTONE_DAYS = [7, 30, 100] as const;

/**
 * A milestone screen already shown: `{ days: 7, seenAt? }`.
 * The app keeps these as `milestones.shown: [7, 30]`.
 *
 * Add-only: once seen, always seen.
 */
export const milestoneChangeSchema = z.object({
  type: z.literal('milestone'),
  op: z.literal('upsert'),
  data: z.object({
    days: z.union(MILESTONE_DAYS.map((d) => z.literal(d))),
    seenAt: timeField.optional(),
  }),
});
export type MilestoneChange = z.output<typeof milestoneChangeSchema>;

export const milestoneApplier: SyncApplier<MilestoneChange> = {
  type: 'milestone',
  table: 'MilestoneSeen',
  schema: milestoneChangeSchema,
  key: ({ data }) => String(data.days),

  async apply({ tx, userId, now }, { data }) {
    const existing = await tx.milestoneSeen.findUnique({
      where: { userId_days: { userId, days: data.days } },
      select: { days: true },
    });
    if (existing) return APPLIED;
    await tx.milestoneSeen.create({
      data: { userId, days: data.days, seenAt: data.seenAt ?? now },
    });
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.milestoneSeen.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'milestone',
        op: 'upsert',
        data: { days: row.days, seenAt: iso(row.seenAt) },
      },
    }));
  },
};

export const milestone = registerApplier(milestoneApplier);
