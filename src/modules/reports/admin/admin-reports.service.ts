import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { DecryptionError } from '../../../common/crypto/aes-gcm';
import { CryptoService } from '../../../common/crypto/crypto.service';
import type { UserKey } from '../../../common/crypto/user-key';
import { AppException } from '../../../common/errors/app.exception';
import type {
  AppRequest,
  StaffContext,
} from '../../../common/types/request.types';
import { Prisma } from '../../../generated/prisma/client';
import {
  ReportStatus,
  ReportTarget,
  StaffRole,
} from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';
import type {
  ModerationResult,
  ReportDetail,
  ReportGroup,
  ReportTargetSummary,
  StaffReport,
} from '../../../types/report.types';
import { AuditService } from '../../admin/audit/audit.service';
import { SessionService } from '../../auth/session.service';
import {
  openShared,
  SHARED_TEXT_CONTEXT,
  UUID_PATTERN,
} from '../../circles/shared-text';
import {
  encodeReportCursor,
  type ListReportsQuery,
  type ModerationActionInput,
} from '../dto/admin-report.dto';
import {
  AUTO_HIDE_REPORTERS,
  isContentTarget,
  lockReportTarget,
  reasonOf,
  REPORT_NOTE_CONTEXT,
  STATUS_FROM_API,
  STATUS_TO_API,
  TARGET_FROM_API,
  TARGET_TO_API,
} from '../report-rules';
import { CIRCLE_AUDIT } from '../../admin/circles/admin-circles.service';
import {
  actorRoleInTx,
  assertMayActOnAccount,
  assertNotLastSuperAdmin,
  lockStaffRoles,
  staffSelfAction,
} from '../../admin/users/staff-rules';
import { USER_AUDIT } from '../../admin/users/admin-users.service';
import { redisOr503 } from '../../auth/auth.service';
import { BoardService } from '../../circles/board/board.service';
import {
  closeCircleByStaff,
  removeMemberByStaff,
} from '../../circles/staff-actions';

/** Reports listed on one item's detail page. */
const DETAIL_REPORTS_MAX = 100;

const reportNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.REPORT_NOT_FOUND);
const actionInvalid = () =>
  new AppException(HttpStatus.BAD_REQUEST, ERROR.REPORT_ACTION_INVALID);
const circleNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.CIRCLE_NOT_FOUND);
const targetGone = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.REPORT_TARGET_GONE);

interface GroupRow {
  targetType: ReportTarget;
  targetId: string;
  reports: number;
  reporters: number;
  spam: number;
  abuse: number;
  inappropriate: number;
  firstAt: Date;
  lastAt: Date;
  reportId: string;
}

/** A testimony or request as moderation sees it (no text). */
interface ContentRow {
  id: string;
  circleId: string;
  userId: string;
  hiddenAt: Date | null;
}

/**
 * The staff side of reports (block 5.5, docs/backend.md section 19), `/v1/admin/reports`,
 * moderators and super admins:
 *
 * - **list:** reports with one status, grouped by the item they are about, newest activity
 *   first, with counts per item (reports, distinct reporters, reasons) and a text-free
 *   summary of the item. No note, no content.
 * - **detail:** one report's item with its words decrypted for this view only (a testimony's
 *   `answered` and `text`, a request's `text`, each with its author's key), every report on
 *   it with the reporter (staff only) and their note (decrypted with the reporter's key).
 *   Audited `report.view` by the route (`@AuditView`).
 * - **act / dismiss:** under the item's lock, does the action and resolves **every open
 *   report on the item** (`ACTIONED` with the action, or `DISMISSED`), with the audit row in
 *   the same transaction.
 */
@Injectable()
export class AdminReportsService {
  private readonly logger = new Logger(AdminReportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
    private readonly boards: BoardService,
  ) {}

  // ─── List ──

  async list(
    query: ListReportsQuery,
  ): Promise<{ items: ReportGroup[]; nextCursor: string | null }> {
    const status = STATUS_FROM_API[query.status];
    const type = query.targetType ? TARGET_FROM_API[query.targetType] : null;
    const typeFilter = type
      ? Prisma.sql`AND "targetType" = ${type}::"ReportTarget"`
      : Prisma.empty;
    const after = query.cursor
      ? Prisma.sql`HAVING (max("createdAt"), "targetType"::text, "targetId") < (${query.cursor.lastAt}::timestamp, ${query.cursor.targetType}, ${query.cursor.targetId})`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<GroupRow[]>`
      SELECT "targetType", "targetId",
        count(*)::int AS reports,
        count(DISTINCT "reporterId")::int AS reporters,
        (count(*) FILTER (WHERE reason = 'spam'))::int AS spam,
        (count(*) FILTER (WHERE reason = 'abuse'))::int AS abuse,
        (count(*) FILTER (WHERE reason = 'inappropriate'))::int AS inappropriate,
        min("createdAt") AS "firstAt",
        max("createdAt") AS "lastAt",
        (array_agg(id ORDER BY "createdAt" DESC, id DESC))[1] AS "reportId"
      FROM "Report"
      WHERE status = ${status}::"ReportStatus" ${typeFilter}
      GROUP BY "targetType", "targetId"
      ${after}
      ORDER BY max("createdAt") DESC, "targetType"::text DESC, "targetId" DESC
      LIMIT ${query.limit + 1}`;

    const page = rows.slice(0, query.limit);
    const summaries = await this.summaries(page);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        reportId: r.reportId,
        targetType: TARGET_TO_API[r.targetType],
        targetId: r.targetId,
        status: query.status,
        reports: r.reports,
        reporters: r.reporters,
        reasons: {
          spam: r.spam,
          abuse: r.abuse,
          inappropriate: r.inappropriate,
          other: r.reports - r.spam - r.abuse - r.inappropriate,
        },
        firstReportedAt: r.firstAt.toISOString(),
        lastReportedAt: r.lastAt.toISOString(),
        flagged: r.reporters >= AUTO_HIDE_REPORTERS,
        target: summaries.get(`${r.targetType}:${r.targetId}`) ?? {
          exists: false,
        },
      })),
      nextCursor:
        rows.length > query.limit && last
          ? encodeReportCursor({
              lastAt: last.lastAt,
              targetType: last.targetType,
              targetId: last.targetId,
            })
          : null,
    };
  }

  /** A text-free summary of each item on the page: a few queries for the whole page. */
  private async summaries(
    rows: readonly GroupRow[],
  ): Promise<Map<string, ReportTargetSummary>> {
    const idsOf = (type: ReportTarget) =>
      rows.filter((r) => r.targetType === type).map((r) => r.targetId);
    const contentSelect = {
      id: true,
      hiddenAt: true,
      circle: { select: { id: true, name: true, deletedAt: true } },
      user: { select: { id: true, name: true, suspendedAt: true } },
    } as const;
    const [testimonies, requests, circles, users] = await Promise.all([
      this.prisma.testimony.findMany({
        where: { id: { in: idsOf(ReportTarget.TESTIMONY) } },
        select: contentSelect,
      }),
      this.prisma.circleRequest.findMany({
        where: { id: { in: idsOf(ReportTarget.CIRCLE_REQUEST) } },
        select: contentSelect,
      }),
      this.prisma.circle.findMany({
        where: { id: { in: idsOf(ReportTarget.CIRCLE) } },
        select: { id: true, name: true, deletedAt: true },
      }),
      this.prisma.user.findMany({
        where: { id: { in: idsOf(ReportTarget.USER) } },
        select: { id: true, name: true, suspendedAt: true },
      }),
    ]);
    const circleRef = (c: {
      id: string;
      name: string;
      deletedAt: Date | null;
    }) => ({
      id: c.id,
      name: c.name,
      closed: c.deletedAt !== null,
    });
    const userRef = (u: {
      id: string;
      name: string;
      suspendedAt: Date | null;
    }) => ({
      id: u.id,
      name: u.name,
      suspended: u.suspendedAt !== null,
    });
    const out = new Map<string, ReportTargetSummary>();
    const addContent = (type: ReportTarget, list: typeof testimonies) => {
      for (const t of list) {
        out.set(`${type}:${t.id}`, {
          exists: true,
          hidden: t.hiddenAt !== null,
          circle: circleRef(t.circle),
          user: userRef(t.user),
        });
      }
    };
    addContent(ReportTarget.TESTIMONY, testimonies);
    addContent(ReportTarget.CIRCLE_REQUEST, requests);
    for (const c of circles) {
      out.set(`${ReportTarget.CIRCLE}:${c.id}`, {
        exists: true,
        circle: circleRef(c),
      });
    }
    for (const u of users) {
      out.set(`${ReportTarget.USER}:${u.id}`, {
        exists: true,
        user: userRef(u),
      });
    }
    return out;
  }

  // ─── Detail ──

  async detail(reportId: string, req: AppRequest): Promise<ReportDetail> {
    const report = await this.findReport(reportId);
    const { targetType: type, targetId } = report;

    const target = await this.targetDetail(type, targetId);
    const rows = await this.prisma.report.findMany({
      where: { targetType: type, targetId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: DETAIL_REPORTS_MAX,
      select: staffReportSelect,
    });
    if (!rows.some((r) => r.id === report.id)) {
      // Older than the newest 100: still show the one asked for.
      const own = await this.prisma.report.findUniqueOrThrow({
        where: { id: report.id },
        select: staffReportSelect,
      });
      rows.push(own);
    }
    const views = await this.staffReports(rows);
    const openReporterCount = new Set(
      rows
        .filter((r) => r.status === ReportStatus.OPEN)
        .map((r) => r.reporterId),
    ).size;

    this.audit.summarize(req, {
      targetType: TARGET_TO_API[type],
      targetId,
      contentShown: target.content !== null,
    });
    return {
      report: views.find((v) => v.id === report.id)!,
      target,
      reports: views,
      openReporters: openReporterCount,
    };
  }

  private async findReport(reportId: string) {
    if (!UUID_PATTERN.test(reportId)) throw reportNotFound();
    const report = await this.prisma.report.findUnique({
      where: { id: reportId.toLowerCase() },
      select: { id: true, targetType: true, targetId: true },
    });
    if (!report) throw reportNotFound();
    return report;
  }

  private async targetDetail(
    type: ReportTarget,
    targetId: string,
  ): Promise<ReportDetail['target']> {
    const base = { type: TARGET_TO_API[type], id: targetId };
    const personSelect = {
      id: true,
      name: true,
      email: true,
      suspendedAt: true,
    } as const;
    const person = (u: {
      id: string;
      name: string;
      email: string;
      suspendedAt: Date | null;
    }) => ({ ...u, suspendedAt: u.suspendedAt?.toISOString() ?? null });

    if (type === ReportTarget.USER) {
      const user = await this.prisma.user.findUnique({
        where: { id: targetId },
        select: personSelect,
      });
      return {
        ...base,
        exists: user !== null,
        circle: null,
        user: user ? person(user) : null,
        content: null,
      };
    }
    if (type === ReportTarget.CIRCLE) {
      const circle = await this.circleDetail(targetId);
      return {
        ...base,
        exists: circle !== null,
        circle,
        user: null,
        content: null,
      };
    }

    const select = {
      id: true,
      circleId: true,
      userId: true,
      hiddenAt: true,
      createdAt: true,
      textEnc: true,
      user: { select: personSelect },
    } as const;
    const row =
      type === ReportTarget.TESTIMONY
        ? await this.prisma.testimony.findUnique({
            where: { id: targetId },
            select: { ...select, answeredEnc: true },
          })
        : await this.prisma.circleRequest.findUnique({
            where: { id: targetId },
            select,
          });
    if (!row) {
      return {
        ...base,
        exists: false,
        hiddenAt: null,
        circle: null,
        user: null,
        content: null,
      };
    }
    const content = await this.openContent(type, row);
    return {
      ...base,
      exists: true,
      hiddenAt: row.hiddenAt?.toISOString() ?? null,
      circle: await this.circleDetail(row.circleId),
      user: person(row.user),
      content,
      ...(content === null && { contentUnreadable: true }),
    };
  }

  /**
   * The reported words, decrypted with the author's key for this moderator's view only.
   * Never logged; a failure is logged by id and error class and shows as unreadable.
   */
  private async openContent(
    type: ReportTarget,
    row: {
      id: string;
      userId: string;
      createdAt: Date;
      textEnc: Uint8Array;
      answeredEnc?: Uint8Array;
    },
  ): Promise<ReportDetail['target']['content']> {
    try {
      const key = await this.crypto.forUser(row.userId);
      if (type === ReportTarget.TESTIMONY) {
        return {
          answered: openShared(
            key,
            row.answeredEnc!,
            SHARED_TEXT_CONTEXT.testimonyAnswered,
          ),
          text: openShared(key, row.textEnc, SHARED_TEXT_CONTEXT.testimonyText),
          createdAt: row.createdAt.toISOString(),
        };
      }
      return {
        text: openShared(key, row.textEnc, SHARED_TEXT_CONTEXT.requestText),
        createdAt: row.createdAt.toISOString(),
      };
    } catch (err) {
      if (!(err instanceof DecryptionError || err instanceof AppException)) {
        throw err;
      }
      this.logger.error(
        `Reported ${TARGET_TO_API[type]} ${row.id} could not be decrypted: ${err.name}`,
      );
      return null;
    }
  }

  private async circleDetail(
    circleId: string,
  ): Promise<ReportDetail['target']['circle']> {
    const circle = await this.prisma.circle.findUnique({
      where: { id: circleId },
      select: {
        id: true,
        name: true,
        deletedAt: true,
        _count: { select: { members: { where: { leftAt: null } } } },
        members: {
          where: { leftAt: null, badge: 'OWNER' },
          select: { user: { select: { id: true, name: true } } },
          take: 1,
        },
      },
    });
    if (!circle) return null;
    return {
      id: circle.id,
      name: circle.name,
      closedAt: circle.deletedAt?.toISOString() ?? null,
      members: circle._count.members,
      owner: circle.members[0]?.user ?? null,
    };
  }

  /** Reports for staff: the reporter, and the note decrypted with the reporter's key. */
  private async staffReports(
    rows: readonly StaffReportRow[],
  ): Promise<StaffReport[]> {
    const handlerIds = [
      ...new Set(rows.map((r) => r.handledById).filter((id) => id !== null)),
    ];
    const handlers = new Map(
      (
        await this.prisma.user.findMany({
          where: { id: { in: handlerIds } },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u]),
    );
    const keys = new Map<string, Promise<UserKey | null>>();
    const keyOf = (userId: string) => {
      let key = keys.get(userId);
      if (!key) {
        key = this.crypto.forUser(userId).catch((err: unknown) => {
          if (err instanceof DecryptionError || err instanceof AppException) {
            return null;
          }
          throw err;
        });
        keys.set(userId, key);
      }
      return key;
    };

    const out: StaffReport[] = [];
    for (const r of rows) {
      out.push({
        id: r.id,
        status: STATUS_TO_API[r.status],
        reason: reasonOf(r.reason),
        note: r.note ? this.openNote(r, await keyOf(r.reporterId)) : null,
        createdAt: r.createdAt.toISOString(),
        reporter: r.reporter,
        handledAt: r.handledAt?.toISOString() ?? null,
        handledBy: r.handledById
          ? (handlers.get(r.handledById) ?? { id: r.handledById, name: '' })
          : null,
        action: r.action,
      });
    }
    return out;
  }

  private openNote(row: StaffReportRow, key: UserKey | null): string | null {
    try {
      if (!key) throw new DecryptionError();
      return key.decrypt(Buffer.from(row.note!, 'base64'), REPORT_NOTE_CONTEXT);
    } catch (err) {
      if (!(err instanceof DecryptionError)) throw err;
      this.logger.error(
        `Report ${row.id} note could not be decrypted: ${err.name}`,
      );
      return null;
    }
  }

  // ─── Act / dismiss ──

  async act(
    reportId: string,
    input: ModerationActionInput,
    staff: StaffContext,
    req: AppRequest,
    now: Date = new Date(),
  ): Promise<ModerationResult> {
    const report = await this.findReport(reportId);
    const { targetType: type, targetId } = report;
    const result: ModerationResult = {
      action: input.action,
      targetType: TARGET_TO_API[type],
      targetId,
      resolved: 0,
    };
    /** Rows for the circle's or person's own history (5.4's actions), besides `report.*`. */
    const extra: {
      action: string;
      targetType: string;
      targetId: string;
      meta: object;
    }[] = [];
    const reason = input.reason;
    const reportMeta = { reportId: report.id };

    await this.prisma.$transaction(async (tx) => {
      await lockReportTarget(tx, type, targetId);
      const content = isContentTarget(type)
        ? await this.contentRow(tx, type, targetId)
        : null;

      await this.assertWasMember(tx, type, targetId, input);
      switch (input.action) {
        case 'hide':
        case 'unhide': {
          if (!isContentTarget(type)) throw actionInvalid();
          if (!content) throw targetGone();
          const hiddenAt =
            input.action === 'hide' ? (content.hiddenAt ?? now) : null;
          await this.setHidden(tx, type, targetId, hiddenAt);
          result.hidden = hiddenAt !== null;
          result.circleId = content.circleId;
          break;
        }
        case 'remove_member': {
          const { circleId, userId } = this.circleAndUser(
            type,
            targetId,
            content,
            input,
          );
          if (!circleId || !userId) throw actionInvalid();
          // 5.4's staff removal: the 4.5 path (code renewed, `memberRemoved`); an owner's
          // circle is handed over first.
          const removed = await removeMemberByStaff(tx, {
            circleId,
            userId,
            now,
          });
          Object.assign(result, { circleId, userId });
          extra.push({
            action: CIRCLE_AUDIT.removeMember,
            targetType: 'circle',
            targetId: circleId,
            meta: { userId, ...removed, ...reportMeta },
          });
          break;
        }
        case 'close_circle': {
          const { circleId } = this.circleAndUser(
            type,
            targetId,
            content,
            input,
          );
          if (!circleId) throw actionInvalid();
          result.circleId = circleId;
          const circle = await tx.circle.findUnique({
            where: { id: circleId },
            select: { deletedAt: true },
          });
          if (!circle) throw circleNotFound();
          // Already closed (from the circles page, or another report): only the reports
          // are resolved.
          if (circle.deletedAt) break;
          const closed = await closeCircleByStaff(tx, {
            circleId,
            staffId: staff.userId,
            reason: reason!,
            now,
          });
          extra.push({
            action: CIRCLE_AUDIT.close,
            targetType: 'circle',
            targetId: circleId,
            meta: { reason, membersNotified: closed.notified, ...reportMeta },
          });
          break;
        }
        case 'suspend_user': {
          const { userId } = this.circleAndUser(type, targetId, content, input);
          if (!userId) throw actionInvalid();
          const changed = await this.suspendInTx(tx, userId, staff, now);
          result.userId = userId;
          extra.push({
            action: USER_AUDIT.suspend,
            targetType: 'user',
            targetId: userId,
            meta: { reason, alreadySuspended: !changed, ...reportMeta },
          });
          break;
        }
      }
      if (content && result.hidden === undefined) {
        result.hidden = content.hiddenAt !== null;
      }

      const { count } = await tx.report.updateMany({
        where: { targetType: type, targetId, status: ReportStatus.OPEN },
        data: {
          status: ReportStatus.ACTIONED,
          handledById: staff.userId,
          handledAt: now,
          action: input.action,
        },
      });
      result.resolved = count;
      for (const row of extra) {
        await this.audit.recordForRequest(
          req,
          { ...row, meta: { ...row.meta } },
          tx,
        );
      }
      await this.audit.recordForRequest(
        req,
        {
          action: `report.${input.action.replace('_', '-')}`,
          targetType: 'report',
          targetId: report.id,
          meta: {
            itemType: result.targetType,
            itemId: targetId,
            resolved: count,
            ...(reason !== undefined && { reason }),
            ...(result.circleId && { circleId: result.circleId }),
            ...(result.userId && { userId: result.userId }),
            ...(result.hidden !== undefined && { hidden: result.hidden }),
          },
        },
        tx,
      );
    });

    if (
      result.circleId &&
      input.action !== 'hide' &&
      input.action !== 'unhide'
    ) {
      await this.boards.circleChanged(result.circleId);
    }
    if (input.action === 'suspend_user' && result.userId) {
      // After the commit, as 5.4's suspend: every session ends and is remembered as
      // suspended (a refresh says ACCOUNT_SUSPENDED). Redis down → 503 with the suspension
      // saved; acting again sweeps them.
      await redisOr503(this.sessions.revokeAllForSuspension(result.userId));
    }
    return result;
  }

  /**
   * 5.4's suspension rules inside this transaction (`staff-rules.ts`): the staff-roles lock,
   * the actor's role read again, nobody on themselves, a staff account only by a super
   * admin, never the last active super admin. Sets `suspendedAt` (kept if already set).
   */
  private async suspendInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    staff: StaffContext,
    now: Date,
  ): Promise<boolean> {
    if (userId === staff.userId) throw staffSelfAction();
    await lockStaffRoles(tx);
    const actorRole = await actorRoleInTx(tx, staff);
    const target = await tx.user.findUnique({
      where: { id: userId },
      select: { staffRole: true, suspendedAt: true },
    });
    if (!target) throw targetGone();
    assertMayActOnAccount(actorRole, target);
    if (target.suspendedAt) return false;
    if (target.staffRole === StaffRole.SUPER_ADMIN) {
      await assertNotLastSuperAdmin(tx, userId);
    }
    await tx.user.update({ where: { id: userId }, data: { suspendedAt: now } });
    return true;
  }

  /**
   * Resolves every open report on the item as `DISMISSED`. A hidden testimony or request
   * comes back: an item with open reports can only have been hidden automatically (an
   * action resolves every open report, and nobody can report a hidden item), so the
   * moderator's "nothing wrong" undoes the automatic hide.
   */
  async dismiss(
    reportId: string,
    staff: StaffContext,
    req: AppRequest,
    now: Date = new Date(),
  ): Promise<ModerationResult> {
    const report = await this.findReport(reportId);
    const { targetType: type, targetId } = report;
    const result: ModerationResult = {
      action: 'dismiss',
      targetType: TARGET_TO_API[type],
      targetId,
      resolved: 0,
    };
    await this.prisma.$transaction(async (tx) => {
      await lockReportTarget(tx, type, targetId);
      // the item before the reports: same row order as hide and a circle delete
      let restored = false;
      if (isContentTarget(type)) {
        const content = await this.contentRow(tx, type, targetId);
        if (!content) throw targetGone();
        if (content.hiddenAt) {
          await this.setHidden(tx, type, targetId, null);
          restored = true;
        }
        result.hidden = false;
      }
      const { count } = await tx.report.updateMany({
        where: { targetType: type, targetId, status: ReportStatus.OPEN },
        data: {
          status: ReportStatus.DISMISSED,
          handledById: staff.userId,
          handledAt: now,
          action: 'dismiss',
        },
      });
      if (count === 0) {
        throw new AppException(
          HttpStatus.CONFLICT,
          ERROR.REPORT_ALREADY_RESOLVED,
        );
      }
      result.resolved = count;
      await this.audit.recordForRequest(
        req,
        {
          action: 'report.dismiss',
          targetType: 'report',
          targetId: report.id,
          meta: {
            itemType: result.targetType,
            itemId: targetId,
            resolved: count,
            restored,
          },
        },
        tx,
      );
    });
    return result;
  }

  /** The testimony or request (no text), read under the item's lock. */
  private async contentRow(
    tx: Prisma.TransactionClient,
    type: ReportTarget,
    id: string,
  ): Promise<ContentRow | null> {
    const select = {
      id: true,
      circleId: true,
      userId: true,
      hiddenAt: true,
    } as const;
    return type === ReportTarget.TESTIMONY
      ? tx.testimony.findUnique({ where: { id }, select })
      : tx.circleRequest.findUnique({ where: { id }, select });
  }

  private async setHidden(
    tx: Prisma.TransactionClient,
    type: ReportTarget,
    id: string,
    hiddenAt: Date | null,
  ): Promise<void> {
    // updateMany: an author's delete committing meanwhile leaves 0 rows, not P2025
    const { count } =
      type === ReportTarget.TESTIMONY
        ? await tx.testimony.updateMany({ where: { id }, data: { hiddenAt } })
        : await tx.circleRequest.updateMany({
            where: { id },
            data: { hiddenAt },
          });
    if (count === 0) throw targetGone();
  }

  /**
   * Which circle and person an action is about: a testimony's or request's own circle and
   * author (it must still exist); the reported circle plus `userId`; the reported person
   * plus `circleId`. A value the report fixes can't be overridden from the body.
   */
  private circleAndUser(
    type: ReportTarget,
    targetId: string,
    content: ContentRow | null,
    input: ModerationActionInput,
  ): { circleId?: string; userId?: string } {
    switch (type) {
      case ReportTarget.TESTIMONY:
      case ReportTarget.CIRCLE_REQUEST:
        if (!content) throw targetGone();
        return { circleId: content.circleId, userId: content.userId };
      case ReportTarget.CIRCLE:
        return { circleId: targetId, userId: input.userId };
      case ReportTarget.USER:
        return { circleId: input.circleId, userId: targetId };
    }
  }

  /**
   * A member named in the body for a reported circle, or a circle named for a reported
   * person, must be (or have been) in it: an action from a report stays about that report.
   */
  private async assertWasMember(
    tx: Prisma.TransactionClient,
    type: ReportTarget,
    targetId: string,
    input: ModerationActionInput,
  ): Promise<void> {
    const pair =
      type === ReportTarget.CIRCLE && input.userId
        ? { circleId: targetId, userId: input.userId }
        : type === ReportTarget.USER && input.circleId
          ? { circleId: input.circleId, userId: targetId }
          : null;
    if (!pair) return;
    const row = await tx.circleMember.findFirst({
      where: pair,
      select: { id: true },
    });
    if (!row) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.MEMBER_NOT_FOUND);
    }
  }
}

const staffReportSelect = {
  id: true,
  status: true,
  reason: true,
  note: true,
  createdAt: true,
  reporterId: true,
  handledAt: true,
  handledById: true,
  action: true,
  reporter: { select: { id: true, name: true, email: true } },
} as const satisfies Prisma.ReportSelect;

type StaffReportRow = Prisma.ReportGetPayload<{
  select: typeof staffReportSelect;
}>;
