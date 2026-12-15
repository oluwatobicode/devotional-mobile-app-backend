import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import {
  CircleBadge,
  type CircleRole,
  type Prisma,
} from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { Circle, InvitePreview } from '../../types/circle.types';
import { NotificationsService } from '../notifications/notifications.service';
import {
  CIRCLE_CHALLENGE_SELECT,
  colorAt,
  inviteLastDay,
  toCircleChallenge,
  TYPE_FROM_DB,
} from './circle.mapper';
import { departCircle, lockCircle, lockUserCircles } from './circle-membership';
import {
  activeMembershipWhere,
  CirclesService,
  MAX_CIRCLES_PER_USER,
} from './circles.service';
import type { UpdateMemberInput } from './dto/circle.dto';
import {
  circleNotFound,
  type CircleMembership,
} from './guards/circle-member.guard';
import {
  issueInvite,
  liveInviteWhere,
  normalizeInviteCode,
  revokeInvite,
} from './invite-code';

/** In `/circles/:id/members/:memberId`, `me` means the caller (the app's own id). */
export const ME = 'me';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const inviteInvalid = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.INVITE_INVALID);
const memberNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.MEMBER_NOT_FOUND);
const forbidden = (error: (typeof ERROR)[keyof typeof ERROR]) =>
  new AppException(HttpStatus.FORBIDDEN, error);

const isManager = (badge: CircleBadge | null) =>
  badge === CircleBadge.OWNER || badge === CircleBadge.ADMIN;

/** What accepting an invite did. */
export interface AcceptResult {
  circle: Circle;
  /** `false`: the caller was already in the circle; nothing changed. */
  joined: boolean;
}

/**
 * Invites and members (block 4.5, docs/backend.md §8): renew the code, look a code up,
 * join with it, change a member's role or badge, remove a member, leave. Locking rules
 * are in `circle-membership.ts`.
 */
@Injectable()
export class CircleMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly circles: CirclesService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * A new code for 7 days; the old one stops working at once. Owner or admin
   * (CircleOwnerGuard, checked again under the circle's lock).
   */
  async renewInvite(membership: CircleMembership): Promise<Circle> {
    const { circleId, userId } = membership;
    await this.prisma.$transaction(async (tx) => {
      await this.lockAsManager(tx, circleId, userId);
      const now = new Date();
      await revokeInvite(tx, circleId, now);
      await issueInvite(tx, circleId, now);
    });
    return this.circles.get(circleId, userId);
  }

  /**
   * What the join screens show for a code. Unknown, malformed, expired, revoked, or a
   * closed circle: the same `404 INVITE_INVALID`, so nothing tells them apart. A full
   * circle still answers (with `full: true`): the app shows its "circle is full" screen.
   */
  async preview(userId: string, rawCode: string): Promise<InvitePreview> {
    const code = normalizeInviteCode(rawCode);
    if (!code) throw inviteInvalid();
    const now = new Date();
    const [invite, user] = await Promise.all([
      this.prisma.circleInvite.findFirst({
        where: liveInviteWhere(code, now),
        select: {
          expiresAt: true,
          circle: {
            select: {
              id: true,
              name: true,
              type: true,
              maxMembers: true,
              challengeStartOn: true,
              challengeMinutes: true,
              createdAt: true,
              challenge: { select: CIRCLE_CHALLENGE_SELECT },
              members: {
                where: { leftAt: null },
                orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
                select: {
                  userId: true,
                  badge: true,
                  user: { select: { name: true } },
                },
              },
            },
          },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true },
      }),
    ]);
    if (!invite) throw inviteInvalid();

    const { circle } = invite;
    const ownerIndex = circle.members.findIndex(
      (m) => m.badge === CircleBadge.OWNER,
    );
    const owner = circle.members[ownerIndex];
    const memberCount = circle.members.length;
    return {
      id: circle.id,
      code,
      name: circle.name,
      type: TYPE_FROM_DB[circle.type],
      memberCount,
      maxMembers: circle.maxMembers,
      full: memberCount >= circle.maxMembers,
      isMember: circle.members.some((m) => m.userId === userId),
      challenge: circle.challenge
        ? toCircleChallenge(
            circle.challenge,
            circle.challengeStartOn ?? circle.createdAt,
            circle.challengeMinutes,
          )
        : null,
      owner: owner
        ? { name: owner.user.name, color: colorAt(ownerIndex) }
        : null,
      expiresOn: inviteLastDay(invite.expiresAt, user?.timezone),
    };
  }

  /**
   * Joins the circle behind a live code, as a doer or a supporter.
   *
   * Under the caller's `lockUserCircles` lock, then the circle's row lock (that order,
   * always): the code is checked again, then the seats (`409 CIRCLE_FULL`), then the
   * caller's 20-circle cap (`409 CIRCLE_LIMIT_REACHED`). Two people racing for the last
   * seat queue on the circle's lock; the second one counts the first and is refused.
   *
   * Already in the circle: nothing changes (their role stays) and the circle comes back
   * with `joined: false` (200), like the app's `joinCircle`, which opens the circle.
   * Someone who left or was removed comes back as a new member (their old row revived:
   * new join time, no badge, default switches).
   */
  async accept(
    userId: string,
    rawCode: string,
    role: CircleRole,
  ): Promise<AcceptResult> {
    const code = normalizeInviteCode(rawCode);
    if (!code) throw inviteInvalid();
    const found = await this.prisma.circleInvite.findFirst({
      where: liveInviteWhere(code, new Date()),
      select: { circleId: true },
    });
    if (!found) throw inviteInvalid();
    const { circleId } = found;

    const joined = await this.prisma.$transaction(async (tx) => {
      await lockUserCircles(tx, userId);
      if (!(await lockCircle(tx, circleId))) throw inviteInvalid();
      const now = new Date();
      const invite = await tx.circleInvite.findFirst({
        where: { ...liveInviteWhere(code, now), circleId },
        select: {
          circle: {
            select: {
              name: true,
              maxMembers: true,
              members: {
                where: { leftAt: null },
                select: { userId: true, badge: true },
              },
            },
          },
        },
      });
      if (!invite) throw inviteInvalid();
      const { circle } = invite;

      if (circle.members.some((m) => m.userId === userId)) return false;
      if (circle.members.length >= circle.maxMembers) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.CIRCLE_FULL);
      }
      const inCircles = await tx.circleMember.count({
        where: activeMembershipWhere(userId),
      });
      if (inCircles >= MAX_CIRCLES_PER_USER) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.CIRCLE_LIMIT_REACHED);
      }

      const fresh = {
        role,
        badge: null,
        joinedAt: now,
        leftAt: null,
        notifyFinishes: true,
        notifyNudges: true,
        notifyEvening: false,
      };
      await tx.circleMember.upsert({
        where: { circleId_userId: { circleId, userId } },
        create: { circleId, userId, ...fresh },
        update: fresh,
      });

      const owner = circle.members.find((m) => m.badge === CircleBadge.OWNER);
      if (owner) {
        const me = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { name: true },
        });
        await this.notifications.notify(tx, {
          kind: 'memberJoined',
          to: owner.userId,
          params: {
            circleId,
            circleName: circle.name,
            from: { id: userId, name: me.name },
          },
          now,
        });
      }
      return true;
    });
    return { circle: await this.circles.get(circleId, userId), joined };
  }

  /**
   * Changes a member's role and / or badge (docs/backend.md §8):
   * - `role`: your own, always; anyone's, if you are the owner or an admin
   *   (`403 CIRCLE_ADMIN_ONLY` otherwise);
   * - `badge` (`admin` / `null`): the owner only (`403 CIRCLE_OWNER_ONLY`), so an
   *   admin can't make or unmake admins; never on the owner
   *   (`403 CIRCLE_OWNER_PROTECTED`): ownership only passes when the owner leaves.
   *
   * No notification: role and badge changes are small, and the app shows them on the
   * members screen.
   */
  async updateMember(
    membership: CircleMembership,
    memberId: string,
    input: UpdateMemberInput,
  ): Promise<Circle> {
    const { circleId, userId } = membership;
    const targetId = this.resolveMember(memberId, userId);
    await this.prisma.$transaction(async (tx) => {
      const caller = await this.lockAsMember(tx, circleId, userId);
      const target = await this.activeMember(tx, circleId, targetId);

      if (input.badge !== undefined) {
        if (caller.badge !== CircleBadge.OWNER) {
          throw forbidden(ERROR.CIRCLE_OWNER_ONLY);
        }
        if (target.badge === CircleBadge.OWNER) {
          throw forbidden(ERROR.CIRCLE_OWNER_PROTECTED);
        }
      }
      if (
        input.role !== undefined &&
        targetId !== userId &&
        !isManager(caller.badge)
      ) {
        throw forbidden(ERROR.CIRCLE_ADMIN_ONLY);
      }

      await tx.circleMember.update({
        where: { id: target.id },
        data: {
          ...(input.role !== undefined && { role: input.role }),
          ...(input.badge !== undefined && { badge: input.badge }),
        },
      });
    });
    return this.circles.get(circleId, userId);
  }

  /**
   * `DELETE /circles/:id/members/:memberId`: yourself (`me` or your own id) → leave;
   * anyone else → remove. Removing needs the owner or an admin
   * (`403 CIRCLE_ADMIN_ONLY`); only the owner removes an admin (`403 CIRCLE_OWNER_ONLY`);
   * nobody removes the owner (`403 CIRCLE_OWNER_PROTECTED`). The removed person gets an
   * inbox item (no push) so they know why the circle is gone.
   *
   * A removal also renews the circle's invite code under the same lock (like
   * `renewInvite`): the code the removed person knows stops working at once, so they can't
   * simply join again with it. Leaving on your own keeps the code.
   */
  async removeMember(
    membership: CircleMembership,
    memberId: string,
  ): Promise<void> {
    const { circleId, userId } = membership;
    const targetId = this.resolveMember(memberId, userId);
    if (targetId === userId) return this.leave(membership);

    await this.prisma.$transaction(async (tx) => {
      const caller = await this.lockAsMember(tx, circleId, userId);
      if (!isManager(caller.badge)) throw forbidden(ERROR.CIRCLE_ADMIN_ONLY);
      const target = await this.activeMember(tx, circleId, targetId);
      if (target.badge === CircleBadge.OWNER) {
        throw forbidden(ERROR.CIRCLE_OWNER_PROTECTED);
      }
      if (
        target.badge === CircleBadge.ADMIN &&
        caller.badge !== CircleBadge.OWNER
      ) {
        throw forbidden(ERROR.CIRCLE_OWNER_ONLY);
      }

      const now = new Date();
      await tx.circleMember.update({
        where: { id: target.id },
        data: { leftAt: now, badge: null },
      });
      // The code they joined with dies with their place (as if the code was renewed): they
      // can only come back with a code someone sends them now. Same lock as the removal.
      await revokeInvite(tx, circleId, now);
      await issueInvite(tx, circleId, now);
      const circle = await tx.circle.findUniqueOrThrow({
        where: { id: circleId },
        select: { name: true },
      });
      await this.notifications.notify(tx, {
        kind: 'memberRemoved',
        to: targetId,
        params: { circleName: circle.name },
        now,
      });
    });
  }

  /**
   * Leaves the circle. The owner's place passes to the oldest admin, then the oldest
   * member (they get a `circleOwner` notification); the last one out deletes the circle.
   */
  async leave(membership: CircleMembership): Promise<void> {
    const { circleId, userId } = membership;
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockCircle(tx, circleId))) throw circleNotFound();
      const circle = await tx.circle.findUniqueOrThrow({
        where: { id: circleId },
        select: { name: true },
      });
      const result = await departCircle(tx, {
        circleId,
        userId,
        circleName: circle.name,
        now: new Date(),
      });
      if (!result.left) throw circleNotFound();
    });
  }

  /** The target's user id: `me` is the caller; anything that isn't a UUID is nobody. */
  private resolveMember(memberId: string, userId: string): string {
    if (memberId === ME) return userId;
    if (!UUID_PATTERN.test(memberId)) throw memberNotFound();
    return memberId.toLowerCase();
  }

  /** Locks the circle and reads the caller's row again under the lock (a guard's view may be stale). */
  private async lockAsMember(
    tx: Prisma.TransactionClient,
    circleId: string,
    userId: string,
  ) {
    if (!(await lockCircle(tx, circleId))) throw circleNotFound();
    const caller = await tx.circleMember.findFirst({
      where: { circleId, userId, leftAt: null },
      select: { id: true, badge: true },
    });
    if (!caller) throw circleNotFound();
    return caller;
  }

  private async lockAsManager(
    tx: Prisma.TransactionClient,
    circleId: string,
    userId: string,
  ) {
    const caller = await this.lockAsMember(tx, circleId, userId);
    if (!isManager(caller.badge)) throw forbidden(ERROR.CIRCLE_ADMIN_ONLY);
    return caller;
  }

  private async activeMember(
    tx: Prisma.TransactionClient,
    circleId: string,
    userId: string,
  ) {
    const member = await tx.circleMember.findFirst({
      where: { circleId, userId, leftAt: null },
      select: { id: true, badge: true },
    });
    if (!member) throw memberNotFound();
    return member;
  }
}
