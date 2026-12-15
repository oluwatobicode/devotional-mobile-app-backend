import { HttpStatus } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { CircleBadge, type Prisma } from '../../generated/prisma/client';
import { circleNotFound } from './guards/circle-member.guard';

/** The caller's place in a circle, read again inside a transaction. */
export interface MemberInTx {
  badge: CircleBadge | null;
  circleName: string;
  userName: string;
  /** The caller's IANA time zone (`User.timezone`), for their local day */
  timeZone: string | null;
}

/**
 * Inside a testimony or request transaction: takes the circle's row lock **shared**
 * (`FOR SHARE`, so posts don't queue behind each other, but do wait for a join, leave,
 * removal or delete, which take it `FOR UPDATE`), then re-reads the caller's membership.
 * Someone removed a moment ago can't post, and the badge used for a delete is current.
 * Same lock order as everything else in circles: the circle, then `notify`'s sync locks.
 */
export async function memberInTx(
  tx: Prisma.TransactionClient,
  circleId: string,
  userId: string,
): Promise<MemberInTx> {
  const locked = await tx.$queryRaw<{ name: string }[]>`
    SELECT name FROM "Circle" WHERE id = ${circleId} AND "deletedAt" IS NULL FOR SHARE`;
  if (locked.length !== 1) throw circleNotFound();
  const member = await tx.circleMember.findFirst({
    where: { circleId, userId, leftAt: null },
    select: {
      badge: true,
      user: { select: { name: true, timezone: true } },
    },
  });
  if (!member) throw circleNotFound();
  return {
    badge: member.badge,
    circleName: locked[0].name,
    userName: member.user.name,
    timeZone: member.user.timezone,
  };
}

/** Everyone else still in the circle (the people a new post notifies). */
export async function otherMembers(
  tx: Prisma.TransactionClient,
  circleId: string,
  userId: string,
): Promise<string[]> {
  const rows = await tx.circleMember.findMany({
    where: { circleId, leftAt: null, userId: { not: userId } },
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
}

/**
 * Who may remove a testimony or request: its author, or the circle's owner or an admin
 * (backend.md §8: owner and admins look after the circle, as they remove members).
 */
export function assertCanRemove(
  member: MemberInTx,
  authorId: string,
  userId: string,
): void {
  if (authorId === userId) return;
  if (
    member.badge === CircleBadge.OWNER ||
    member.badge === CircleBadge.ADMIN
  ) {
    return;
  }
  throw new AppException(HttpStatus.FORBIDDEN, ERROR.REMOVE_NOT_ALLOWED);
}
