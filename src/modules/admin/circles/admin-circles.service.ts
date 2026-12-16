import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { AppRequest } from '../../../common/types/request.types';
import type { Prisma } from '../../../generated/prisma/client';
import { CircleBadge } from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AdminPage } from '../../../types/admin-content.types';
import type {
  AdminCircleCloseResult,
  AdminCircleDetail,
  AdminCircleListItem,
  AdminCircleTransferResult,
  AdminMemberRemovedResult,
} from '../../../types/admin-users.types';
import { BoardService } from '../../circles/board/board.service';
import {
  BADGE_FROM_DB,
  CIRCLE_CHALLENGE_SELECT,
  ROLE_FROM_DB,
  toCircleChallenge,
  TYPE_FROM_DB,
} from '../../circles/circle.mapper';
import { normalizeInviteCode } from '../../circles/invite-code';
import {
  closeCircleByStaff,
  removeMemberByStaff,
  transferCircleByStaff,
} from '../../circles/staff-actions';
import { AuditService } from '../audit/audit.service';
import { toPage } from '../content/admin-page';
import { isUuid } from '../users/admin-users.dto';
import type {
  AdminCircleListQuery,
  CloseCircleInput,
  TransferCircleInput,
} from './admin-circles.dto';

/** Audit actions written by this service (`AuditLog.action`). */
export const CIRCLE_AUDIT = {
  close: 'circle.close',
  transfer: 'circle.transfer',
  removeMember: 'circle.remove-member',
} as const;

const circleNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.CIRCLE_NOT_FOUND);
const memberNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.MEMBER_NOT_FOUND);

const LIST_SELECT = {
  id: true,
  name: true,
  type: true,
  maxMembers: true,
  createdAt: true,
  deletedAt: true,
  _count: { select: { members: { where: { leftAt: null } } } },
  members: {
    where: { leftAt: null, badge: CircleBadge.OWNER },
    take: 1,
    select: { user: { select: { id: true, name: true } } },
  },
} as const satisfies Prisma.CircleSelect;

type ListRow = Prisma.CircleGetPayload<{ select: typeof LIST_SELECT }>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toListItem(row: ListRow): AdminCircleListItem {
  return {
    id: row.id,
    name: row.name,
    type: TYPE_FROM_DB[row.type],
    memberCount: row._count.members,
    maxMembers: row.maxMembers,
    owner: row.members[0]?.user ?? null,
    createdAt: row.createdAt.toISOString(),
    closedAt: iso(row.deletedAt),
  };
}

/**
 * Staff panel circles (block 5.4, docs/backend.md §19 "Circles"): search, detail (no
 * testimony or request text), close, transfer ownership, remove members. The writes are
 * the plain functions in `circles/staff-actions.ts` (the same lock, notification and
 * invite-renewal paths as members' own actions), each run with its audit row in one
 * transaction.
 */
@Injectable()
export class AdminCirclesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly boards: BoardService,
  ) {}

  /** Name containing `q` (any case), the circle with id `q`, or with invite code `q`. */
  async list(
    query: AdminCircleListQuery,
  ): Promise<AdminPage<AdminCircleListItem>> {
    const and: Prisma.CircleWhereInput[] = [];
    if (query.q) {
      const or: Prisma.CircleWhereInput[] = [
        { name: { contains: query.q, mode: 'insensitive' } },
      ];
      if (isUuid(query.q)) or.push({ id: query.q.toLowerCase() });
      const code = normalizeInviteCode(query.q);
      if (code) or.push({ invites: { some: { code } } });
      and.push({ OR: or });
    }
    if (query.closed !== undefined) {
      and.push({ deletedAt: query.closed ? { not: null } : null });
    }
    if (query.cursor) {
      const [at, id] = query.cursor;
      const createdAt = new Date(at);
      and.push({
        OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
      });
    }
    const rows = await this.prisma.circle.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: LIST_SELECT,
    });
    return toPage(rows, query.limit, toListItem, (r) => [
      r.createdAt.toISOString(),
      r.id,
    ]);
  }

  /**
   * One circle, open or closed: members (with their email, for support), the challenge,
   * the live code, counts. Testimonies and requests only as counts: staff see their text
   * only through a report (5.5). Audited as `circle.view`.
   */
  async detail(id: string): Promise<AdminCircleDetail> {
    if (!isUuid(id)) throw circleNotFound();
    const circle = await this.prisma.circle.findUnique({
      where: { id: id.toLowerCase() },
      select: {
        id: true,
        name: true,
        type: true,
        maxMembers: true,
        createdAt: true,
        deletedAt: true,
        closedReason: true,
        closedByStaffId: true,
        challengeStartOn: true,
        challengeMinutes: true,
        challenge: { select: CIRCLE_CHALLENGE_SELECT },
        invites: {
          where: { revokedAt: null },
          take: 1,
          select: { code: true, expiresAt: true },
        },
        members: {
          orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
          select: {
            userId: true,
            role: true,
            badge: true,
            joinedAt: true,
            leftAt: true,
            user: { select: { name: true, email: true, suspendedAt: true } },
          },
        },
        _count: {
          select: {
            testimonies: true,
            requests: true,
            nudges: true,
            gapCovers: true,
          },
        },
      },
    });
    if (!circle) throw circleNotFound();

    const current = circle.members.filter((m) => !m.leftAt);
    const closedBy = circle.closedByStaffId
      ? await this.prisma.user.findUnique({
          where: { id: circle.closedByStaffId },
          select: { id: true, name: true },
        })
      : null;
    const invite = circle.invites[0];
    return {
      id: circle.id,
      name: circle.name,
      type: TYPE_FROM_DB[circle.type],
      maxMembers: circle.maxMembers,
      createdAt: circle.createdAt.toISOString(),
      closedAt: iso(circle.deletedAt),
      closedReason: circle.closedReason,
      closedBy,
      challenge: circle.challenge
        ? toCircleChallenge(
            circle.challenge,
            circle.challengeStartOn ?? circle.createdAt,
            circle.challengeMinutes,
          )
        : null,
      invite: invite
        ? { code: invite.code, expiresAt: invite.expiresAt.toISOString() }
        : null,
      members: current.map((m) => ({
        userId: m.userId,
        name: m.user.name,
        email: m.user.email,
        role: ROLE_FROM_DB[m.role],
        badge: m.badge ? BADGE_FROM_DB[m.badge] : null,
        joinedAt: m.joinedAt.toISOString(),
        suspended: m.user.suspendedAt !== null,
      })),
      counts: {
        members: current.length,
        formerMembers: circle.members.length - current.length,
        testimonies: circle._count.testimonies,
        requests: circle._count.requests,
        nudges: circle._count.nudges,
        gapCovers: circle._count.gapCovers,
      },
    };
  }

  /** Closes the circle for everyone (soft); members are told; the reason stays with staff. */
  async close(
    req: AppRequest,
    id: string,
    input: CloseCircleInput,
  ): Promise<AdminCircleCloseResult> {
    const circleId = this.parseId(id);
    const now = new Date();
    const { notified } = await this.prisma.$transaction(async (tx) => {
      const result = await closeCircleByStaff(tx, {
        circleId,
        staffId: req.staff!.userId,
        reason: input.reason,
        now,
      });
      await this.audit.recordForRequest(
        req,
        {
          action: CIRCLE_AUDIT.close,
          targetType: 'circle',
          targetId: circleId,
          meta: { reason: input.reason, membersNotified: result.notified },
        },
        tx,
      );
      return result;
    });
    await this.boards.circleChanged(circleId);
    return {
      id: circleId,
      closedAt: now.toISOString(),
      membersNotified: notified,
    };
  }

  /** Makes a current member the owner; the old owner stays as a plain member. */
  async transfer(
    req: AppRequest,
    id: string,
    input: TransferCircleInput,
  ): Promise<AdminCircleTransferResult> {
    const circleId = this.parseId(id);
    const result = await this.prisma.$transaction(async (tx) => {
      const result = await transferCircleByStaff(tx, {
        circleId,
        newOwnerId: input.userId,
        now: new Date(),
      });
      await this.audit.recordForRequest(
        req,
        {
          action: CIRCLE_AUDIT.transfer,
          targetType: 'circle',
          targetId: circleId,
          meta: {
            to: input.userId,
            from: result.previousOwnerId,
            changed: result.changed,
          },
        },
        tx,
      );
      return result;
    });
    await this.boards.circleChanged(circleId);
    return { id: circleId, ownerId: input.userId, ...result };
  }

  /** Removes a member (the owner too: the circle is handed over); the invite code is renewed. */
  async removeMember(
    req: AppRequest,
    id: string,
    userId: string,
  ): Promise<AdminMemberRemovedResult> {
    const circleId = this.parseId(id);
    if (!isUuid(userId)) throw memberNotFound();
    const memberId = userId.toLowerCase();
    const result = await this.prisma.$transaction(async (tx) => {
      const result = await removeMemberByStaff(tx, {
        circleId,
        userId: memberId,
        now: new Date(),
      });
      await this.audit.recordForRequest(
        req,
        {
          action: CIRCLE_AUDIT.removeMember,
          targetType: 'circle',
          targetId: circleId,
          meta: { userId: memberId, ...result },
        },
        tx,
      );
      return result;
    });
    await this.boards.circleChanged(circleId);
    return { circleId, userId: memberId, ...result };
  }

  private parseId(id: string): string {
    if (!isUuid(id)) throw circleNotFound();
    return id.toLowerCase();
  }
}
