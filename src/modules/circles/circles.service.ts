import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { localDateToDb, localToday } from '../../common/utils/dates';
import {
  CircleBadge,
  CircleRole,
  type Prisma,
} from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { Circle, CircleNotify } from '../../types/circle.types';
import { NotificationsService } from '../notifications/notifications.service';
import { deleteCircleWithReports } from '../reports/report-cleanup';
import { BoardService } from './board/board.service';
import {
  boardExpectation,
  CIRCLE_SELECT,
  maxMembersFor,
  minutesToStore,
  toCircle,
  toNotify,
} from './circle.mapper';
import { lockCircle, lockUserCircles } from './circle-membership';
import { CircleWallService } from './circle-wall.service';
import { CircleHelpService } from './help/help.service';
import type {
  CircleChallengeInput,
  CircleNotifyInput,
  CreateCircleInput,
  UpdateCircleInput,
} from './dto/circle.dto';
import {
  circleNotFound,
  type CircleMembership,
} from './guards/circle-member.guard';
import { issueInvite } from './invite-code';

export { lockUserCircles };

/**
 * The most circles one person can be in (owned or joined). Circles are
 * small and personal (family, a cell group, a prayer partner); nobody needs
 * dozens, and a cap keeps a runaway script from creating thousands of rows.
 * 4.5 (joining) checks the same cap with `lockUserCircles`.
 */
export const MAX_CIRCLES_PER_USER = 20;

/** The circles a user is in right now: a member row with no `leftAt`, circle not deleted. */
export const activeMembershipWhere = (
  userId: string,
): Prisma.CircleMemberWhereInput => ({
  userId,
  leftAt: null,
  circle: { deletedAt: null },
});

/** Circles (block 4.4): create, list, detail, rename / change challenge, delete, the caller's switches. */
@Injectable()
export class CirclesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly boards: BoardService,
    private readonly wall: CircleWallService,
    private readonly help: CircleHelpService,
  ) {}

  /** Every circle the user is in, oldest first (the app adds new ones at the end). */
  async list(userId: string): Promise<Circle[]> {
    const [rows, timeZone] = await Promise.all([
      this.prisma.circle.findMany({
        where: {
          deletedAt: null,
          members: { some: { userId, leftAt: null } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: CIRCLE_SELECT,
      }),
      this.timeZoneOf(userId),
    ]);
    const boards = await this.boards.boardsFor(rows.map(boardExpectation));
    // 4.7: who the viewer nudged and covered today, covers left this week.
    const help = await this.help.forViewer(userId, timeZone, rows, boards);
    return rows.map((row) => ({
      ...toCircle(row, { userId, timeZone }, boards.get(row.id)),
      ...help.get(row.id),
    }));
  }

  /** One circle; the caller is a member (CircleMemberGuard). */
  async get(circleId: string, userId: string): Promise<Circle> {
    const [row, timeZone] = await Promise.all([
      this.prisma.circle.findFirst({
        where: { id: circleId, deletedAt: null },
        select: CIRCLE_SELECT,
      }),
      this.timeZoneOf(userId),
    ]);
    if (!row) throw circleNotFound();
    const [boards, wall] = await Promise.all([
      this.boards.boardsFor([boardExpectation(row)]),
      // Testimonies and requests (4.8): only here, never in the list.
      this.wall.forCircle(circleId, userId),
    ]);
    const help = await this.help.forViewer(userId, timeZone, [row], boards);
    return {
      ...toCircle(row, { userId, timeZone }, boards.get(row.id)),
      ...wall,
      ...help.get(row.id),
    };
  }

  /** The user's time zone (the invite's last day is shown on their calendar). */
  private async timeZoneOf(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    return user?.timezone ?? null;
  }

  /**
   * A new circle with the caller as its owner (a doer, like the app's
   * `createCircle`). 12 seats, or 2 for a partner circle. It gets its first
   * invite code at once: the app goes straight to the invite screen.
   */
  async create(userId: string, input: CreateCircleInput): Promise<Circle> {
    const circleId = await this.prisma.$transaction(async (tx) => {
      await lockUserCircles(tx, userId);
      const inCircles = await tx.circleMember.count({
        where: activeMembershipWhere(userId),
      });
      if (inCircles >= MAX_CIRCLES_PER_USER) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.CIRCLE_LIMIT_REACHED);
      }

      const challenge = input.challenge
        ? await this.startChallenge(tx, userId, input.challenge)
        : { challengeId: null, challengeStartOn: null, challengeMinutes: null };

      const circle = await tx.circle.create({
        data: {
          name: input.name,
          type: input.type,
          maxMembers: maxMembersFor(input.type),
          ...challenge,
          members: {
            create: {
              userId,
              role: CircleRole.DOER,
              badge: CircleBadge.OWNER,
            },
          },
        },
        select: { id: true },
      });
      await issueInvite(tx, circle.id, new Date());
      return circle.id;
    });
    return this.get(circleId, userId);
  }

  /**
   * Rename and / or change the challenge (owner or admin, CircleOwnerGuard).
   * The same challenge again keeps its start day (the app's restart with
   * new minutes); another one starts today, on the caller's day; `null`
   * stops it. The minutes sent are kept either way (prayer challenges).
   */
  async update(
    membership: CircleMembership,
    input: UpdateCircleInput,
  ): Promise<Circle> {
    const { circleId, userId } = membership;
    await this.prisma.$transaction(async (tx) => {
      // The guard's view may be stale: lock the circle and read the caller's badge again
      // (an admin demoted or removed a moment ago can't rename it), as members changes do.
      if (!(await lockCircle(tx, circleId))) throw circleNotFound();
      const caller = await tx.circleMember.findFirst({
        where: { circleId, userId, leftAt: null },
        select: { badge: true },
      });
      if (!caller) throw circleNotFound();
      if (
        caller.badge !== CircleBadge.OWNER &&
        caller.badge !== CircleBadge.ADMIN
      ) {
        throw new AppException(HttpStatus.FORBIDDEN, ERROR.CIRCLE_ADMIN_ONLY);
      }
      const current = await tx.circle.findFirst({
        where: { id: circleId, deletedAt: null },
        select: { challengeId: true, challengeStartOn: true },
      });
      if (!current) throw circleNotFound();

      const data: Prisma.CircleUncheckedUpdateInput = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.challenge === null) {
        data.challengeId = null;
        data.challengeStartOn = null;
        data.challengeMinutes = null;
      } else if (input.challenge !== undefined) {
        const started = await this.startChallenge(tx, userId, input.challenge);
        const same =
          started.challengeId === current.challengeId &&
          current.challengeStartOn !== null;
        data.challengeId = started.challengeId;
        data.challengeMinutes = started.challengeMinutes;
        data.challengeStartOn = same
          ? current.challengeStartOn
          : started.challengeStartOn;
      }
      await tx.circle.update({ where: { id: circleId }, data });
    });
    return this.get(circleId, userId);
  }

  /**
   * Deletes the circle and everything in it (members, invites, nudges,
   * covers, testimonies, requests cascade). Owner only (CircleOwnerGuard);
   * checked again inside the transaction, under the circle's lock (so a join
   * can't slip in unnotified). Every other member gets a `circleDeleted`
   * notification in the same transaction, before the rows go. Hard delete:
   * the owner asked for it, and testimonies and requests are members' private
   * words. `Circle.deletedAt` stays for staff closing a circle (5.4).
   */
  async remove(membership: CircleMembership): Promise<void> {
    const { circleId, userId } = membership;
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockCircle(tx, circleId))) throw circleNotFound();
      const circle = await tx.circle.findFirst({
        where: {
          id: circleId,
          members: {
            some: { userId, leftAt: null, badge: CircleBadge.OWNER },
          },
        },
        select: {
          name: true,
          members: {
            where: { leftAt: null },
            select: { userId: true, user: { select: { name: true } } },
          },
        },
      });
      if (!circle) throw circleNotFound();

      const owner = circle.members.find((m) => m.userId === userId);
      const others = circle.members
        .map((m) => m.userId)
        .filter((id) => id !== userId);
      if (others.length) {
        await this.notifications.notify(tx, {
          kind: 'circleDeleted',
          to: others,
          params: {
            circleName: circle.name,
            from: { id: userId, name: owner?.user.name ?? 'The owner' },
          },
        });
      }

      await deleteCircleWithReports(tx, circleId);
    });
  }

  /** The caller's own switches for this circle (any member). */
  async setNotify(
    membership: CircleMembership,
    input: CircleNotifyInput,
  ): Promise<CircleNotify> {
    const row = await this.prisma.circleMember.update({
      where: { id: membership.memberId },
      data: {
        ...(input.finishes !== undefined && {
          notifyFinishes: input.finishes,
        }),
        ...(input.nudges !== undefined && { notifyNudges: input.nudges }),
        ...(input.evening !== undefined && { notifyEvening: input.evening }),
      },
      select: {
        notifyFinishes: true,
        notifyNudges: true,
        notifyEvening: true,
      },
    });
    return toNotify(row);
  }

  /**
   * The challenge must exist (`400 UNKNOWN_CHALLENGE`). It starts today,
   * on the caller's local day (the app's `startChallenge` uses the phone's).
   * The circle's minutes are kept for prayer challenges.
   */
  private async startChallenge(
    tx: Prisma.TransactionClient,
    userId: string,
    input: CircleChallengeInput,
  ): Promise<{
    challengeId: string;
    challengeStartOn: Date;
    challengeMinutes: number | null;
  }> {
    const challenge = await tx.challenge.findUnique({
      where: { id: input.id },
      select: { id: true, kind: true },
    });
    if (!challenge) {
      throw new AppException(HttpStatus.BAD_REQUEST, ERROR.UNKNOWN_CHALLENGE);
    }
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    return {
      challengeId: challenge.id,
      challengeStartOn: localDateToDb(localToday(user?.timezone)),
      challengeMinutes: minutesToStore(challenge.kind, input.minutes),
    };
  }
}
