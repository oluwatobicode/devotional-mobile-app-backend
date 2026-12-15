import { z } from 'zod';
import { timeField } from '../dto/fields';
import { notify } from '../../notifications/notifications.service';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

/** Streak lengths that get a celebration screen (the app's `MILESTONES`). */
export const MILESTONE_DAYS = [7, 30, 100] as const;

/**
 * The server's inbox item for a milestone: one per user and milestone, so its id is fixed.
 * The app's own local item was `milestone-<days>`; it drops that one when this arrives.
 */
export const milestoneInboxId = (userId: string, days: number): string =>
  `srv-milestone-${days}-${userId}`;

/**
 * A milestone screen already shown: `{ days: 7, seenAt? }`.
 * The app keeps these as `milestones.shown: [7, 30]`.
 *
 * Add-only: once seen, always seen. The first time, the same transaction makes the badge's
 * inbox item (the app's `claimMilestone` text, block 4.3), so every phone shows it and its
 * read / dismissed state syncs. A re-push finds the milestone and makes nothing.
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
