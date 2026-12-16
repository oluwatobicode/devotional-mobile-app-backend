import { z } from 'zod';
import { timeField } from '../dto/fields';
import { notify } from '../../notifications/notifications.service';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

// Streak lengths that get a celebration screen (the app's `MILESTONES`).
export const MILESTONE_DAYS = [7, 30, 100] as const;

// fixed inbox id per user and milestone
export const milestoneInboxId = (userId: string, days: number): string =>
  `srv-milestone-${days}-${userId}`;

// milestone: add-only; first time also makes the badge's inbox item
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
    const seenAt = data.seenAt ?? now;
    await tx.milestoneSeen.create({
      data: { userId, days: data.days, seenAt },
    });
    await notify(tx, {
      kind: 'milestone',
      to: userId,
      params: { days: data.days },
      inboxItemId: milestoneInboxId(userId, data.days),
      now: seenAt,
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
