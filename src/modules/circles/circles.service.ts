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

// max circles per user (owned or joined)
export const MAX_CIRCLES_PER_USER = 20;

// The circles a user is in right now: a member row with no `leftAt`, circle not deleted.
export const activeMembershipWhere = (
  userId: string,
): Prisma.CircleMemberWhereInput => ({
  userId,
  leftAt: null,
  circle: { deletedAt: null },
});

// circles: create, list, detail, update, delete, switches
@Injectable()
export class CirclesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly boards: BoardService,
    private readonly wall: CircleWallService,
    private readonly help: CircleHelpService,
  ) {}

  // Every circle the user is in, oldest first (the app adds new ones at the end).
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

  // One circle; the caller is a member (CircleMemberGuard).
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

  // The user's time zone (the invite's last day is shown on their calendar).
  private async timeZoneOf(userId: string): Promise<string | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    return user?.timezone ?? null;
  }

  // create circle: caller is owner; 12 seats or 2 for partner; first invite code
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

  // update name / challenge; same challenge keeps its start day
  async update(
    membership: CircleMembership,
    input: UpdateCircleInput,
  ): Promise<Circle> {
    const { circleId, userId } = membership;
    await this.prisma.$transaction(async (tx) => {
      // guard view may be stale: lock and re-read the caller's badge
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

  // delete circle: owner only, under lock; members notified before rows go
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

  // The caller's own switches for this circle (any member).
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

  // start a challenge today on the caller's day; unknown → 400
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
