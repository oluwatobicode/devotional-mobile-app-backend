import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { ActorType } from '../../generated/prisma/enums';
import { PrismaService } from '../../prisma/prisma.service';
import { userSyncLockKey } from '../../prisma/user-sync-lock';
import type { CampaignChannel } from '../../types/admin-campaigns.types';
import {
  audienceFromJson,
  audienceWhere,
  DEFAULT_CAMPAIGN_HREF,
  type RecipientFacts,
  recipientPlan,
  type RecipientSkip,
} from '../admin/campaigns/campaign-rules';
import { notify } from '../notifications/notifications.service';

/** "Now" for the sender: when a scheduled campaign is due. Pinned in tests. */
export const CAMPAIGN_CLOCK = Symbol('CAMPAIGN_CLOCK');
export type CampaignClock = () => Date;
export const systemCampaignClock: CampaignClock = () => new Date();

/** Limits per tick; tests lower them. */
export const CAMPAIGN_SENDER_LIMITS = Symbol('CAMPAIGN_SENDER_LIMITS');
export interface CampaignSenderLimits {
  /** Users written as recipient rows per expansion step (one statement each). */
  expandPage: number;
  /** Recipients handled per transaction (each takes that many sync locks in `notify`). */
  deliverPage: number;
  /**
   * Recipients handled per tick, all campaigns together. With a tick every 10 s, 1,000 is
   * 100 a second: under half of what the push worker sends (2,000 per 5 s tick), so a big
   * campaign never holds up circle pushes for more than a few seconds.
   */
  perTick: number;
}
export const DEFAULT_CAMPAIGN_LIMITS: CampaignSenderLimits = {
  expandPage: 5_000,
  deliverPage: 100,
  perTick: 1_000,
};

export interface CampaignTickResult {
  started: number;
  /** Recipient rows written this tick. */
  expanded: number;
  /** Recipients given an inbox item and / or a queued push. */
  sent: number;
  skipped: number;
  finished: number;
}

interface CampaignRow {
  id: string;
  status: string;
  channel: CampaignChannel;
  subject: string | null;
  body: string;
  deepLink: string | null;
  audience: unknown;
}

/**
 * Sends staff campaigns (block 5.6, docs/backend.md §19 "Messages"). Runs in the worker
 * (`campaign-sender` queue, every 10 s, plus "send now"); safe with any number of workers.
 *
 * 1. **Start** (exactly once): one `UPDATE … SET status = 'SENDING' WHERE status = 'SCHEDULED'
 *    AND scheduledAt <= now`. Postgres re-checks the status under the row lock, so of two
 *    workers only one gets the row back.
 * 2. **Expand**: the audience (as on the preview) becomes `CampaignRecipient` rows, `PENDING`,
 *    5,000 users a step, keyset on the user id, only people who existed when it started. The
 *    step holds the campaign row (`FOR NO KEY UPDATE`), so two workers expand in turn and each
 *    continues from the other's cursor; `ON CONFLICT DO NOTHING` on (campaign, user) makes a
 *    repeat harmless.
 * 3. **Deliver**: pages of `PENDING` rows claimed `FOR UPDATE SKIP LOCKED` (two workers take
 *    different people), in one transaction with the campaign row held `FOR SHARE`: each
 *    person's facts are read now (deleted, suspended, staff, "News from Lamba" off, a device),
 *    then `notify` makes the inbox item and / or the push and the row becomes `SENT` (with the
 *    item and push ids) or `SKIPPED` (with why). The row and the notification commit together,
 *    so a retry or a second worker never sends twice; a failure rolls both back.
 * 4. **Finish**: `SENT` once every row is written and none is `PENDING`.
 *
 * **Cancel** (the admin route) takes the campaign row `FOR UPDATE`, which waits for any page
 * in flight, then marks the rest `SKIPPED` / `CANCELLED`; the next page sees the status and
 * stops. Logs hold counts only: never a recipient's id or email, nor the campaign's text.
 */
@Injectable()
export class CampaignSenderService {
  private readonly logger = new Logger(CampaignSenderService.name);
  private readonly limits: CampaignSenderLimits;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CAMPAIGN_CLOCK) private readonly clock: CampaignClock,
    @Optional()
    @Inject(CAMPAIGN_SENDER_LIMITS)
    limits?: Partial<CampaignSenderLimits>,
  ) {
    this.limits = { ...DEFAULT_CAMPAIGN_LIMITS, ...limits };
  }

  /** One round: start what is due, then expand and deliver up to `perTick` recipients. */
  async tick(
    override: Partial<CampaignSenderLimits> = {},
  ): Promise<CampaignTickResult> {
    const limits = { ...this.limits, ...override };
    const now = this.clock();
    const result: CampaignTickResult = {
      started: await this.startDue(now),
      expanded: 0,
      sent: 0,
      skipped: 0,
      finished: 0,
    };

    const sending = await this.prisma.campaign.findMany({
      where: { status: 'SENDING', orgId: null },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, expandedAt: true },
    });
    let budget = limits.perTick;
    for (const c of sending) {
      if (!c.expandedAt) {
        result.expanded += await this.expand(c.id, now, limits.expandPage);
      }
      while (budget > 0) {
        const page = await this.deliverPage(
          c.id,
          Math.min(limits.deliverPage, budget),
          now,
        );
        if (!page) break;
        budget -= page.sent + page.skipped;
        result.sent += page.sent;
        result.skipped += page.skipped;
      }
      if (await this.finishIfDone(c.id, now)) result.finished++;
      if (budget <= 0) break;
    }

    if (
      result.started ||
      result.expanded ||
      result.sent ||
      result.skipped ||
      result.finished
    ) {
      this.logger.log(
        `Campaigns: started ${result.started}, recipients written ${result.expanded}, sent ${result.sent}, skipped ${result.skipped}, finished ${result.finished}`,
      );
    }
    return result;
  }

  /** Scheduled campaigns whose time has come → `SENDING`, each exactly once. */
  private async startDue(now: Date): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; scheduledAt: Date }[]>`
        UPDATE "Campaign"
        SET status = 'SENDING', "startedAt" = ${now}, "updatedAt" = ${now}
        WHERE status = 'SCHEDULED' AND "orgId" IS NULL AND "scheduledAt" <= ${now}
        RETURNING id, "scheduledAt"`;
      for (const r of rows) {
        await tx.auditLog.create({
          data: {
            actorType: ActorType.SYSTEM,
            action: 'campaign.start',
            targetType: 'campaign',
            targetId: r.id,
            meta: { scheduledAt: r.scheduledAt.toISOString() },
          },
        });
      }
      return rows.length;
    });
  }

  /** Writes recipient rows until the audience is done (or the campaign stopped). */
  private async expand(
    campaignId: string,
    now: Date,
    pageSize: number,
  ): Promise<number> {
    let written = 0;
    for (;;) {
      const step = await this.prisma.$transaction(async (tx) => {
        const [c] = await tx.$queryRaw<
          {
            status: string;
            audience: unknown;
            expandedAt: Date | null;
            expandCursor: string | null;
            startedAt: Date | null;
          }[]
        >`
          SELECT status, audience, "expandedAt", "expandCursor", "startedAt"
          FROM "Campaign" WHERE id = ${campaignId} FOR NO KEY UPDATE`;
        if (!c || c.status !== 'SENDING' || c.expandedAt) return null;

        const audience = audienceFromJson(c.audience);
        const after = c.expandCursor ?? '';
        const joinedBy = c.startedAt ?? now;
        const [page] = await tx.$queryRaw<
          { picked: bigint; inserted: bigint; last: string | null }[]
        >`
          WITH picked AS (
            SELECT u.id FROM "User" u
            LEFT JOIN "UserEngagement" e ON e."userId" = u.id
            WHERE u.id > ${after} AND u."createdAt" <= ${joinedBy}
              AND ${audienceWhere(audience)}
            ORDER BY u.id
            LIMIT ${pageSize}
          ), inserted AS (
            INSERT INTO "CampaignRecipient" (id, "campaignId", "userId", status)
            SELECT gen_random_uuid()::text, ${campaignId}, id, 'PENDING' FROM picked
            ON CONFLICT ("campaignId", "userId") DO NOTHING
            RETURNING 1
          )
          SELECT (SELECT count(*) FROM picked) AS picked,
                 (SELECT count(*) FROM inserted) AS inserted,
                 (SELECT max(id) FROM picked) AS last`;
        const picked = Number(page.picked);
        if (picked < pageSize) {
          const total = await tx.campaignRecipient.count({
            where: { campaignId },
          });
          await tx.campaign.update({
            where: { id: campaignId },
            data: {
              expandedAt: now,
              expandCursor: null,
              recipientCount: total,
            },
          });
          return { inserted: Number(page.inserted), done: true };
        }
        await tx.campaign.update({
          where: { id: campaignId },
          data: { expandCursor: page.last },
        });
        return { inserted: Number(page.inserted), done: false };
      });
      if (!step) return written;
      written += step.inserted;
      if (step.done) return written;
    }
  }

  /** Handles up to `limit` pending recipients in one transaction; null when none (or stopped). */
  private async deliverPage(
    campaignId: string,
    limit: number,
    now: Date,
  ): Promise<{ sent: number; skipped: number } | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const [c] = await tx.$queryRaw<CampaignRow[]>`
          SELECT id, status, channel, subject, body, "deepLink", audience
          FROM "Campaign" WHERE id = ${campaignId} FOR SHARE`;
        if (!c || c.status !== 'SENDING') return null;

        const rows = await tx.$queryRaw<
          { id: string; userId: string | null }[]
        >`
          SELECT id, "userId" FROM "CampaignRecipient"
          WHERE "campaignId" = ${campaignId} AND status = 'PENDING'
          ORDER BY id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return null;

        const userIds = rows.flatMap((r) => (r.userId ? [r.userId] : []));
        // every sync lock in one sorted pass (no deadlock), before the facts (opt-outs seen)
        for (const userId of [...userIds].sort()) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(userId)}))`;
        }
        const facts = await this.factsOf(tx, userIds);
        const audience = audienceFromJson(c.audience);
        const skips = new Map<RecipientSkip, string[]>();
        const byOnly = new Map<'push' | 'inbox' | 'both', string[]>();
        const rowOf = new Map<string, string>();
        for (const r of rows) {
          const f: RecipientFacts = (r.userId && facts.get(r.userId)) || {
            exists: false,
            suspended: false,
            staff: false,
            announcements: false,
            hasDevice: false,
          };
          const plan = recipientPlan(c.channel, audience, f);
          if ('skip' in plan) {
            skips.set(plan.skip, [...(skips.get(plan.skip) ?? []), r.id]);
            continue;
          }
          const key = plan.only ?? 'both';
          byOnly.set(key, [...(byOnly.get(key) ?? []), r.userId!]);
          rowOf.set(r.userId!, r.id);
        }

        // `notify` takes the same locks again (re-entrant, so free)

        const params = {
          campaignId: c.id,
          title: c.subject ?? '',
          body: c.body,
          href: c.deepLink ?? DEFAULT_CAMPAIGN_HREF,
        };
        const sent: {
          id: string;
          inbox: string | null;
          outbox: string | null;
        }[] = [];
        for (const [only, to] of byOnly) {
          const outcomes = await notify(tx, {
            kind: 'campaign',
            to,
            params,
            only: only === 'both' ? undefined : only,
            now,
          });
          for (const o of outcomes) {
            sent.push({
              id: rowOf.get(o.userId)!,
              inbox: o.inboxItemId,
              outbox: o.outboxId,
            });
          }
        }

        if (sent.length) {
          await tx.$executeRaw`
            UPDATE "CampaignRecipient" r
            SET status = 'SENT', "sentAt" = ${now},
                "inboxItemId" = s.inbox, "pushOutboxId" = s.outbox
            FROM jsonb_to_recordset(${JSON.stringify(sent)}::jsonb)
              AS s(id text, inbox text, outbox text)
            WHERE r.id = s.id`;
        }
        let skipped = 0;
        for (const [reason, ids] of skips) {
          skipped += ids.length;
          await tx.campaignRecipient.updateMany({
            where: { id: { in: ids } },
            data: { status: 'SKIPPED', error: reason },
          });
        }
        return { sent: sent.length, skipped };
      },
      { timeout: 30_000 },
    );
  }

  /** One read for a page of recipients: what decides whether they get it. */
  private async factsOf(
    tx: Prisma.TransactionClient,
    userIds: string[],
  ): Promise<Map<string, RecipientFacts>> {
    if (!userIds.length) return new Map();
    const rows = await tx.$queryRaw<
      {
        id: string;
        suspended: boolean;
        staff: boolean;
        announcements: boolean;
        hasDevice: boolean;
      }[]
    >`
      SELECT u.id,
             u."suspendedAt" IS NOT NULL AS suspended,
             u."staffRole" IS NOT NULL AS staff,
             COALESCE(p."notifyAnnouncements", TRUE) AS announcements,
             EXISTS (SELECT 1 FROM "PushToken" t WHERE t."userId" = u.id) AS "hasDevice"
      FROM "User" u
      LEFT JOIN "Preferences" p ON p."userId" = u.id
      WHERE u.id = ANY(${userIds}::text[])`;
    return new Map(rows.map((r) => [r.id, { ...r, exists: true }]));
  }

  /** `SENT` once every recipient row is written and handled. */
  private async finishIfDone(campaignId: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "Campaign" c
        SET status = 'SENT', "sentAt" = ${now}, "updatedAt" = ${now}
        WHERE c.id = ${campaignId} AND c.status = 'SENDING' AND c."expandedAt" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM "CampaignRecipient" r
            WHERE r."campaignId" = c.id AND r.status = 'PENDING')
        RETURNING c.id`;
      if (!rows.length) return false;
      const counts = await tx.campaignRecipient.groupBy({
        by: ['status'],
        where: { campaignId },
        _count: { _all: true },
      });
      await tx.auditLog.create({
        data: {
          actorType: ActorType.SYSTEM,
          action: 'campaign.finish',
          targetType: 'campaign',
          targetId: campaignId,
          meta: Object.fromEntries(
            counts.map((c) => [c.status.toLowerCase(), c._count._all]),
          ),
        },
      });
      return true;
    });
  }
}
