import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { AppRequest } from '../../../common/types/request.types';
import { Prisma } from '../../../generated/prisma/client';
import { CampaignStatus } from '../../../generated/prisma/enums';
import {
  CAMPAIGN_JOB,
  CAMPAIGN_QUEUE,
  CAMPAIGN_RUN_NOW_JOB_ID,
} from '../../../jobs/campaign-sender.queue';
import { PrismaService } from '../../../prisma/prisma.service';
import type {
  AdminCampaign,
  AdminCampaignDetail,
  AdminCampaignPage,
  CampaignAudience,
  CampaignAudiencePreview,
  CampaignChannel,
  CampaignStats,
} from '../../../types/admin-campaigns.types';
import { ADMIN_CLOCK, type AdminClock } from '../admin.clock';
import { AuditService } from '../audit/audit.service';
import { toPage } from '../content/admin-page';
import { queueRunNow } from '../content/run-now';
import { UUID_PATTERN } from '../../circles/shared-text';
import type {
  CreateCampaign,
  ListCampaignsQuery,
  UpdateCampaign,
} from './admin-campaigns.dto';
import { CAMPAIGN_SCHEDULE_MAX_DAYS } from './admin-campaigns.dto';
import {
  audienceFromJson,
  audienceWhere,
  mayReleaseCampaign,
  RECIPIENT_SKIP,
} from './campaign-rules';

const CAMPAIGN_SELECT = {
  id: true,
  channel: true,
  subject: true,
  body: true,
  deepLink: true,
  audience: true,
  status: true,
  scheduledAt: true,
  startedAt: true,
  sentAt: true,
  cancelledAt: true,
  cancelledById: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  expandedAt: true,
} as const satisfies Prisma.CampaignSelect;
type Row = Prisma.CampaignGetPayload<{ select: typeof CAMPAIGN_SELECT }>;

/** Statuses a campaign can still be edited, scheduled or sent from. */
const EDITABLE: CampaignStatus[] = [
  CampaignStatus.DRAFT,
  CampaignStatus.SCHEDULED,
];
/** Statuses it can be cancelled from. */
const CANCELLABLE: CampaignStatus[] = [...EDITABLE, CampaignStatus.SENDING];

const iso = (d: Date | null) => d?.toISOString() ?? null;
/** Schedule and send release the campaign to its stored audience. */
const releasing = (_status: CampaignStatus, stored: CampaignAudience) => stored;
const num = (v: bigint | number | null | undefined) => Number(v ?? 0);

/**
 * Staff campaigns (block 5.6, docs/backend.md §19 "Messages"): drafts, the audience preview,
 * schedule, send now, cancel, list and detail. Lamba staff campaigns only (`orgId` null). The
 * worker (`CampaignSenderService`) sends them. Every write is audited in its transaction.
 */
@Injectable()
export class AdminCampaignsService {
  private readonly logger = new Logger(AdminCampaignsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    @InjectQueue(CAMPAIGN_QUEUE) private readonly queue: Queue,
  ) {}

  async list(query: ListCampaignsQuery): Promise<AdminCampaignPage> {
    const after = query.cursor;
    const rows = await this.prisma.campaign.findMany({
      where: {
        orgId: null,
        ...(query.status && { status: query.status }),
        ...(after && {
          OR: [
            { createdAt: { lt: new Date(after[0]) } },
            { createdAt: new Date(after[0]), id: { lt: after[1] } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: CAMPAIGN_SELECT,
    });
    const names = await this.namesOf(rows);
    return toPage(
      rows,
      query.limit,
      (r) => toCampaign(r, names),
      (r) => [r.createdAt.toISOString(), r.id],
    );
  }

  async get(id: string): Promise<AdminCampaignDetail> {
    const row = await this.find(id);
    const [names, stats] = await Promise.all([
      this.namesOf([row]),
      this.stats(row),
    ]);
    return { ...toCampaign(row, names), stats };
  }

  async create(body: CreateCampaign, req: AppRequest): Promise<AdminCampaign> {
    const staffId = req.staff!.userId;
    const id = await this.prisma.$transaction(async (tx) => {
      const row = await tx.campaign.create({
        data: {
          orgId: null,
          createdById: staffId,
          updatedById: staffId,
          channel: body.channel,
          subject: body.title,
          body: body.body,
          deepLink: body.deepLink,
          audience: { ...body.audience },
          createdAt: this.clock(),
          updatedAt: this.clock(),
        },
        select: { id: true },
      });
      await this.audit.recordForRequest(
        req,
        {
          action: 'campaign.create',
          targetType: 'campaign',
          targetId: row.id,
          meta: { channel: body.channel, audience: { ...body.audience } },
        },
        tx,
      );
      return row.id;
    });
    return this.view(id);
  }

  async update(
    id: string,
    patch: UpdateCampaign,
    req: AppRequest,
  ): Promise<AdminCampaign> {
    // A scheduled campaign is already released to phones: changing it takes the right to
    // release it with the audience it will then have (else a content editor could rewrite a
    // message a super admin scheduled, or widen a staff-only test to everyone).
    const release = (status: CampaignStatus, stored: CampaignAudience) =>
      status === CampaignStatus.SCHEDULED ? (patch.audience ?? stored) : null;
    await this.inEditable(id, req, release, async (tx) => {
      await tx.campaign.update({
        where: { id },
        data: {
          ...(patch.title !== undefined && { subject: patch.title }),
          ...(patch.body !== undefined && { body: patch.body }),
          ...(patch.channel !== undefined && { channel: patch.channel }),
          ...(patch.deepLink !== undefined && { deepLink: patch.deepLink }),
          ...(patch.audience !== undefined && {
            audience: { ...patch.audience },
          }),
          updatedById: req.staff!.userId,
          updatedAt: this.clock(),
        },
      });
      return {
        action: 'campaign.update',
        meta: {
          changed: Object.keys(patch).sort(),
          ...(patch.audience && { audience: { ...patch.audience } }),
        },
      };
    });
    return this.view(id);
  }

  /** Sends at `at` (the worker starts it at the first tick after). */
  async schedule(
    id: string,
    at: Date,
    req: AppRequest,
  ): Promise<AdminCampaign> {
    const now = this.clock();
    if (
      at.getTime() <= now.getTime() ||
      at.getTime() - now.getTime() > CAMPAIGN_SCHEDULE_MAX_DAYS * 86_400_000
    ) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        ERROR.CAMPAIGN_TIME_INVALID,
      );
    }
    await this.inEditable(id, req, releasing, async (tx, before) => {
      await tx.campaign.update({
        where: { id },
        data: {
          status: CampaignStatus.SCHEDULED,
          scheduledAt: at,
          updatedById: req.staff!.userId,
          updatedAt: now,
        },
      });
      return {
        action: 'campaign.schedule',
        meta: { at: at.toISOString(), from: before },
      };
    });
    return this.view(id);
  }

  /**
   * Sends now: scheduled for this moment, and a `run-now` job for the worker so it starts
   * within a second (the next 10-second tick would start it anyway).
   */
  async sendNow(id: string, req: AppRequest): Promise<AdminCampaign> {
    const now = this.clock();
    await this.inEditable(id, req, releasing, async (tx, before) => {
      await tx.campaign.update({
        where: { id },
        data: {
          status: CampaignStatus.SCHEDULED,
          scheduledAt: now,
          updatedById: req.staff!.userId,
          updatedAt: now,
        },
      });
      return { action: 'campaign.send', meta: { from: before } };
    });
    try {
      await queueRunNow(
        this.queue,
        CAMPAIGN_JOB.RUN_NOW,
        CAMPAIGN_RUN_NOW_JOB_ID,
        {
          attempts: 1,
        },
      );
    } catch (err) {
      // Saved as due: the worker's next tick starts it.
      this.logger.warn(
        `Could not queue the campaign sender: ${(err as Error).message}`,
      );
    }
    return this.view(id);
  }

  /**
   * Stops a draft, a scheduled campaign or one that is sending. Waits for a page the worker is
   * sending (the campaign row lock), then every recipient not handled yet is `SKIPPED`
   * (`CANCELLED`) and their pushes still waiting in the outbox are skipped too. Inbox items
   * and pushes already made stay.
   */
  async cancel(id: string, req: AppRequest): Promise<AdminCampaignDetail> {
    this.checkId(id);
    const now = this.clock();
    await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ status: CampaignStatus }[]>`
          SELECT status FROM "Campaign"
          WHERE id = ${id} AND "orgId" IS NULL FOR UPDATE`;
        if (!row) {
          throw new AppException(
            HttpStatus.NOT_FOUND,
            ERROR.CAMPAIGN_NOT_FOUND,
          );
        }
        if (!CANCELLABLE.includes(row.status)) {
          throw new AppException(HttpStatus.CONFLICT, ERROR.CAMPAIGN_FINISHED);
        }
        await tx.campaign.update({
          where: { id },
          data: {
            status: CampaignStatus.CANCELLED,
            cancelledAt: now,
            cancelledById: req.staff!.userId,
            updatedAt: now,
          },
        });
        const pushesStopped = await tx.$executeRaw`
          UPDATE "PushOutbox" o
          SET status = 'SKIPPED', error = 'CANCELLED', "settledAt" = ${now}
          FROM "CampaignRecipient" r
          WHERE r."campaignId" = ${id} AND r."pushOutboxId" = o.id
            AND o.status = 'PENDING'`;
        const recipients = await tx.campaignRecipient.updateMany({
          where: { campaignId: id, status: 'PENDING' },
          data: { status: 'SKIPPED', error: RECIPIENT_SKIP.CANCELLED },
        });
        await this.audit.recordForRequest(
          req,
          {
            action: 'campaign.cancel',
            targetType: 'campaign',
            targetId: id,
            meta: {
              from: row.status,
              recipientsStopped: recipients.count,
              pushesStopped,
            },
          },
          tx,
        );
      },
      { timeout: 30_000 },
    );
    return this.get(id);
  }

  /** How many people an audience reaches now (before saving, or for a saved campaign). */
  async preview(
    audience: CampaignAudience,
    channel: CampaignChannel | null,
  ): Promise<CampaignAudiencePreview> {
    const [counts] = await this.prisma.$queryRaw<
      {
        total: bigint;
        suspended: bigint;
        optedOut: bigint;
        withDevice: bigint;
        reachableAny: bigint;
        reachablePush: bigint;
        computedAt: Date | null;
      }[]
    >`
      SELECT count(*) AS total,
             count(*) FILTER (WHERE s.suspended) AS suspended,
             count(*) FILTER (WHERE NOT s.announcements) AS "optedOut",
             count(*) FILTER (WHERE s.device) AS "withDevice",
             count(*) FILTER (WHERE NOT s.suspended AND s.announcements) AS "reachableAny",
             count(*) FILTER (WHERE NOT s.suspended AND s.announcements AND s.device) AS "reachablePush",
             max(s."computedAt") AS "computedAt"
      FROM (
        SELECT u."suspendedAt" IS NOT NULL AS suspended,
               COALESCE(p."notifyAnnouncements", TRUE) AS announcements,
               EXISTS (SELECT 1 FROM "PushToken" t WHERE t."userId" = u.id) AS device,
               e."updatedAt" AS "computedAt"
        FROM "User" u
        LEFT JOIN "UserEngagement" e ON e."userId" = u.id
        LEFT JOIN "Preferences" p ON p."userId" = u.id
        WHERE ${audienceWhere(audience)}
      ) s`;
    return {
      audience,
      total: num(counts?.total),
      suspended: num(counts?.suspended),
      optedOut: num(counts?.optedOut),
      withDevice: num(counts?.withDevice),
      reachable: num(
        channel === 'PUSH' ? counts?.reachablePush : counts?.reachableAny,
      ),
      channel,
      segmentsComputedAt: iso(counts?.computedAt ?? null),
    };
  }

  async previewSaved(id: string): Promise<CampaignAudiencePreview> {
    const row = await this.find(id);
    return this.preview(
      audienceFromJson(row.audience),
      row.channel as CampaignChannel,
    );
  }

  // ─── Helpers ──

  /**
   * Runs `change` on a campaign that can still be edited (DRAFT or SCHEDULED), holding its row
   * so the worker can't start it meanwhile (its start re-checks the status), and writes the
   * audit row `change` returns in the same transaction.
   *
   * `release` returns the audience the change releases to phones (schedule, send, editing a
   * scheduled campaign), or null when it releases nothing: then the caller must be allowed to
   * release to it (`mayReleaseCampaign`: super admins; content editors for staff only),
   * checked on the row as locked, else `403 STAFF_ROLE_REQUIRED`.
   */
  private async inEditable(
    id: string,
    req: AppRequest,
    release: (
      status: CampaignStatus,
      stored: CampaignAudience,
    ) => CampaignAudience | null,
    change: (
      tx: Prisma.TransactionClient,
      before: CampaignStatus,
    ) => Promise<{ action: string; meta: Record<string, unknown> }>,
  ): Promise<void> {
    this.checkId(id);
    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        { status: CampaignStatus; audience: unknown }[]
      >`
        SELECT status, audience FROM "Campaign"
        WHERE id = ${id} AND "orgId" IS NULL FOR UPDATE`;
      if (!row) {
        throw new AppException(HttpStatus.NOT_FOUND, ERROR.CAMPAIGN_NOT_FOUND);
      }
      if (!EDITABLE.includes(row.status)) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ERROR.CAMPAIGN_NOT_EDITABLE,
        );
      }
      const released = release(row.status, audienceFromJson(row.audience));
      if (released && !mayReleaseCampaign(req.staff!.role, released)) {
        throw new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_ROLE_REQUIRED);
      }
      const entry = await change(tx, row.status);
      await this.audit.recordForRequest(
        req,
        { ...entry, targetType: 'campaign', targetId: id },
        tx,
      );
    });
  }

  private checkId(id: string): void {
    if (!UUID_PATTERN.test(id)) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.CAMPAIGN_NOT_FOUND);
    }
  }

  private async find(id: string): Promise<Row> {
    this.checkId(id);
    const row = await this.prisma.campaign.findFirst({
      where: { id, orgId: null },
      select: CAMPAIGN_SELECT,
    });
    if (!row) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.CAMPAIGN_NOT_FOUND);
    }
    return row;
  }

  private async view(id: string): Promise<AdminCampaign> {
    const row = await this.find(id);
    return toCampaign(row, await this.namesOf([row]));
  }

  private async namesOf(rows: Row[]): Promise<Map<string, string>> {
    const ids = [
      ...new Set(
        rows.flatMap((r) => [r.createdById, r.cancelledById ?? []].flat()),
      ),
    ];
    if (!ids.length) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  /** Recipient status counts, and what became of the pushes and inbox items it made. */
  private async stats(row: Row): Promise<CampaignStats> {
    const [statuses, push, inbox] = await Promise.all([
      this.prisma.campaignRecipient.groupBy({
        by: ['status', 'error'],
        where: { campaignId: row.id },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<{ status: string | null; n: bigint }[]>`
        SELECT o.status::text AS status, count(*) AS n
        FROM "CampaignRecipient" r
        LEFT JOIN "PushOutbox" o ON o.id = r."pushOutboxId"
        WHERE r."campaignId" = ${row.id} AND r."pushOutboxId" IS NOT NULL
        GROUP BY 1`,
      this.prisma.$queryRaw<{ made: bigint; read: bigint }[]>`
        SELECT count(*) AS made, count(i."readAt") AS read
        FROM "CampaignRecipient" r
        LEFT JOIN "InboxItem" i ON i.id = r."inboxItemId"
        WHERE r."campaignId" = ${row.id} AND r."inboxItemId" IS NOT NULL`,
    ]);
    const stats: CampaignStats = {
      recipients: 0,
      expanded: row.expandedAt !== null,
      pending: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      skippedBy: {},
      push: {
        queued: 0,
        waiting: 0,
        delivered: 0,
        skipped: 0,
        failed: 0,
        expired: 0,
      },
      inbox: { made: num(inbox[0]?.made), read: num(inbox[0]?.read) },
    };
    for (const s of statuses) {
      const count = s._count._all;
      stats.recipients += count;
      if (s.status === 'PENDING') stats.pending += count;
      if (s.status === 'SENT') stats.sent += count;
      if (s.status === 'FAILED') stats.failed += count;
      if (s.status === 'SKIPPED') {
        stats.skipped += count;
        const why = s.error ?? 'UNKNOWN';
        stats.skippedBy[why] = (stats.skippedBy[why] ?? 0) + count;
      }
    }
    for (const p of push) {
      const count = num(p.n);
      stats.push.queued += count;
      if (p.status === null) stats.push.expired += count;
      else if (p.status === 'PENDING' || p.status === 'SENDING') {
        stats.push.waiting += count;
      } else if (p.status === 'SENT') stats.push.delivered += count;
      else if (p.status === 'SKIPPED') stats.push.skipped += count;
      else if (p.status === 'FAILED') stats.push.failed += count;
    }
    return stats;
  }
}

function toCampaign(r: Row, names: Map<string, string>): AdminCampaign {
  const person = (id: string | null) =>
    id && names.has(id) ? { id, name: names.get(id)! } : null;
  return {
    id: r.id,
    title: r.subject ?? '',
    body: r.body,
    channel: r.channel as CampaignChannel,
    deepLink: r.deepLink,
    audience: audienceFromJson(r.audience),
    status: r.status,
    scheduledAt: iso(r.scheduledAt),
    startedAt: iso(r.startedAt),
    sentAt: iso(r.sentAt),
    cancelledAt: iso(r.cancelledAt),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    createdBy: person(r.createdById),
    cancelledBy: person(r.cancelledById),
  };
}
