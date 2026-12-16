import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { CryptoService } from '../../common/crypto/crypto.service';
import { AppException } from '../../common/errors/app.exception';
import type { Prisma } from '../../generated/prisma/client';
import {
  ActorType,
  CircleBadge,
  ReportStatus,
  ReportTarget,
} from '../../generated/prisma/enums';
import { PrismaService } from '../../prisma/prisma.service';
import type { ReportReceipt } from '../../types/report.types';
import { AuditService } from '../admin/audit/audit.service';
import { UUID_PATTERN } from '../circles/shared-text';
import type { CreateReportInput } from './dto/report.dto';
import {
  AUTO_HIDE_REPORTERS,
  isContentTarget,
  lockReportTarget,
  openReporters,
  reasonOf,
  REPORT_NOTE_CONTEXT,
  STATUS_TO_API,
  TARGET_FROM_API,
  TARGET_TO_API,
} from './report-rules';

const error = (status: HttpStatus, e: (typeof ERROR)[keyof typeof ERROR]) =>
  new AppException(status, e);

/** What a reporter can't see answers exactly like what doesn't exist (ids can't be probed). */
const NOT_FOUND: Record<ReportTarget, () => AppException> = {
  TESTIMONY: () => error(HttpStatus.NOT_FOUND, ERROR.TESTIMONY_NOT_FOUND),
  CIRCLE_REQUEST: () => error(HttpStatus.NOT_FOUND, ERROR.REQUEST_NOT_FOUND),
  CIRCLE: () => error(HttpStatus.NOT_FOUND, ERROR.CIRCLE_NOT_FOUND),
  USER: () => error(HttpStatus.NOT_FOUND, ERROR.MEMBER_NOT_FOUND),
};
const ownItem = () => error(HttpStatus.BAD_REQUEST, ERROR.CANNOT_REPORT_OWN);

type ReportRow = {
  id: string;
  targetType: ReportTarget;
  targetId: string;
  reason: string;
  status: ReportStatus;
  createdAt: Date;
};

/**
 * `POST /v1/reports` (block 5.5, docs/backend.md section 19 "Reporting in the app").
 *
 * - **Who may report what:** only what the reporter can see. A testimony or request: a
 *   current member of its circle, and not hidden (hidden reads as gone, as in 4.8). A
 *   circle: a current member. A person: someone who shares a circle with them now.
 *   Anything else answers like a missing item (`404 TESTIMONY_NOT_FOUND` /
 *   `REQUEST_NOT_FOUND` / `CIRCLE_NOT_FOUND` / `MEMBER_NOT_FOUND`), so ids can't be probed.
 * - **Not your own:** yourself, your own testimony or request, a circle you own →
 *   `400 CANNOT_REPORT_OWN` (an owner deletes their own circle instead).
 * - **One open report per reporter and item**, under the item's advisory lock
 *   (`lockReportTarget`): reporting again while yours is open returns it (`200`, nothing
 *   changes, the note is not replaced). Once staff handle it, a new report is a new row.
 * - **Three distinct open reporters hide** a testimony or request (`hiddenAt`, written in
 *   the same transaction, with a `SYSTEM` audit row `report.auto-hide`). Circles and people
 *   are only flagged for review (the staff list's `flagged`): closing a circle or
 *   suspending someone takes a person's decision.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
  ) {}

  async create(
    reporterId: string,
    input: CreateReportInput,
    now: Date = new Date(),
  ): Promise<{ report: ReportReceipt; created: boolean }> {
    const type = TARGET_FROM_API[input.targetType];
    const targetId = input.targetId.toLowerCase();
    if (type === ReportTarget.USER && targetId === reporterId) throw ownItem();
    if (!UUID_PATTERN.test(targetId)) throw NOT_FOUND[type]();

    // Encrypted before the transaction (loading the key reads the user row).
    const note = input.note
      ? Buffer.from(
          await this.crypto.encryptFor(
            reporterId,
            input.note,
            REPORT_NOTE_CONTEXT,
          ),
        ).toString('base64')
      : null;

    const { row, created } = await this.prisma.$transaction(async (tx) => {
      await lockReportTarget(tx, type, targetId);
      await this.assertCanReport(tx, reporterId, type, targetId);

      const existing = await tx.report.findFirst({
        where: {
          reporterId,
          targetType: type,
          targetId,
          status: ReportStatus.OPEN,
        },
        select: reportSelect,
      });
      if (existing) return { row: existing, created: false };

      const row = await tx.report.create({
        data: {
          reporterId,
          targetType: type,
          targetId,
          reason: input.reason,
          note,
          createdAt: now,
        },
        select: reportSelect,
      });
      if (isContentTarget(type)) await this.autoHide(tx, type, targetId, now);
      return { row, created: true };
    });
    return { report: toReceipt(row), created };
  }

  /** Throws unless `reporterId` may report the item (see the class comment). */
  private async assertCanReport(
    tx: Prisma.TransactionClient,
    reporterId: string,
    type: ReportTarget,
    targetId: string,
  ): Promise<void> {
    const notFound = NOT_FOUND[type];
    switch (type) {
      case ReportTarget.TESTIMONY:
      case ReportTarget.CIRCLE_REQUEST: {
        const where = { id: targetId, hiddenAt: null };
        const item =
          type === ReportTarget.TESTIMONY
            ? await tx.testimony.findFirst({
                where,
                select: { circleId: true, userId: true },
              })
            : await tx.circleRequest.findFirst({
                where,
                select: { circleId: true, userId: true },
              });
        if (!item) throw notFound();
        // Membership under the circle's lock FOR SHARE (as a post does, 4.8): a removal
        // that committed first is seen.
        if (!(await this.memberRow(tx, item.circleId, reporterId))) {
          throw notFound();
        }
        if (item.userId === reporterId) throw ownItem();
        return;
      }
      case ReportTarget.CIRCLE: {
        const member = await this.memberRow(tx, targetId, reporterId);
        if (!member) throw notFound();
        if (member.badge === CircleBadge.OWNER) throw ownItem();
        return;
      }
      case ReportTarget.USER: {
        const shared = await tx.circleMember.findFirst({
          where: {
            userId: targetId,
            leftAt: null,
            circle: {
              deletedAt: null,
              members: { some: { userId: reporterId, leftAt: null } },
            },
          },
          select: { id: true },
        });
        if (!shared) throw notFound();
        return;
      }
    }
  }

  /** The reporter's current place in a circle that isn't closed, read under its lock FOR SHARE. */
  private async memberRow(
    tx: Prisma.TransactionClient,
    circleId: string,
    userId: string,
  ): Promise<{ badge: CircleBadge | null } | null> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Circle" WHERE id = ${circleId} AND "deletedAt" IS NULL FOR SHARE`;
    if (locked.length !== 1) return null;
    return tx.circleMember.findFirst({
      where: { circleId, userId, leftAt: null },
      select: { badge: true },
    });
  }

  /** At three distinct open reporters, hides the testimony or request (once). */
  private async autoHide(
    tx: Prisma.TransactionClient,
    type: ReportTarget,
    targetId: string,
    now: Date,
  ): Promise<void> {
    const reporters = await openReporters(tx, type, targetId);
    if (reporters < AUTO_HIDE_REPORTERS) return;
    const where = { id: targetId, hiddenAt: null };
    const data = { hiddenAt: now };
    const { count } =
      type === ReportTarget.TESTIMONY
        ? await tx.testimony.updateMany({ where, data })
        : await tx.circleRequest.updateMany({ where, data });
    if (count === 0) return;
    await this.audit.record(
      {
        actorType: ActorType.SYSTEM,
        actorId: null,
        action: 'report.auto-hide',
        targetType: TARGET_TO_API[type],
        targetId,
        meta: { openReporters: reporters },
      },
      tx,
    );
  }
}

const reportSelect = {
  id: true,
  targetType: true,
  targetId: true,
  reason: true,
  status: true,
  createdAt: true,
} as const satisfies Prisma.ReportSelect;

function toReceipt(row: ReportRow): ReportReceipt {
  return {
    id: row.id,
    targetType: TARGET_TO_API[row.targetType],
    targetId: row.targetId,
    reason: reasonOf(row.reason),
    status: STATUS_TO_API[row.status],
    createdAt: row.createdAt.toISOString(),
  };
}
