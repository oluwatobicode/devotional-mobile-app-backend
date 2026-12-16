import { HttpStatus } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { CircleBadge, type Prisma } from '../../generated/prisma/client';
import { notify } from '../notifications/notifications.service';
import { userSyncLockKey } from '../../prisma/user-sync-lock';
import {
  departCircle,
  lockCircle,
  removeMemberInTx,
} from './circle-membership';
import { issueInvite, revokeInvite } from './invite-code';

/**
 * What staff do to circles (block 5.4, docs/backend.md §19 "What influencing circles
 * means"): close, hand over, remove a member. Plain functions on the caller's
 * transaction, like `circle-membership.ts`, so the admin routes (`AdminCirclesService`)
 * and report actions (5.5) share them and write their audit row in the same
 * transaction. Each takes the circle's row lock first (the documented order: any
 * per-user circle lock, then the circle, then `notify`'s sync locks).
 */

/**
 * Locks the circle like `lockCircle`, but tells a closed circle (`409 CIRCLE_CLOSED`)
 * from one that doesn't exist (`404 CIRCLE_NOT_FOUND`): staff see closed circles,
 * members don't.
 */
export async function lockOpenCircleForStaff(
  tx: Prisma.TransactionClient,
  circleId: string,
): Promise<void> {
  if (await lockCircle(tx, circleId)) return;
  const closed = await tx.circle.findUnique({
    where: { id: circleId },
    select: { id: true },
  });
  throw closed
    ? new AppException(HttpStatus.CONFLICT, ERROR.CIRCLE_CLOSED)
    : new AppException(HttpStatus.NOT_FOUND, ERROR.CIRCLE_NOT_FOUND);
}

const memberNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.MEMBER_NOT_FOUND);

async function activeMember(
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

const circleName = async (tx: Prisma.TransactionClient, circleId: string) =>
  (
    await tx.circle.findUniqueOrThrow({
      where: { id: circleId },
      select: { name: true },
    })
  ).name;

/**
 * Closes a circle. Unlike the owner's delete (4.4) it is a **soft** close: `deletedAt`,
 * `closedByStaffId` and `closedReason` are set and the rows stay (a report may point at
 * its testimonies and requests). A closed circle is `404` to its members everywhere
 * (every circle read, the guards, the board, the evening job and the push switches check
 * `deletedAt`), its code is revoked, and it no longer counts toward anyone's 20 circles.
 *
 * Like the owner's delete, every member still in it is told in the same transaction
 * (`circleClosed`: "The Lamba team closed this circle"; never the reason). Returns the
 * number told. Already closed → `409 CIRCLE_CLOSED`; unknown → `404 CIRCLE_NOT_FOUND`.
 * The caller clears the board cache after the commit (`BoardService.circleChanged`).
 */
export async function closeCircleByStaff(
  tx: Prisma.TransactionClient,
  args: { circleId: string; staffId: string; reason: string; now: Date },
): Promise<{ notified: number }> {
  const { circleId, now } = args;
  await lockOpenCircleForStaff(tx, circleId);
  const circle = await tx.circle.findUniqueOrThrow({
    where: { id: circleId },
    select: {
      name: true,
      members: { where: { leftAt: null }, select: { userId: true } },
    },
  });
  await tx.circle.update({
    where: { id: circleId },
    data: {
      deletedAt: now,
      closedByStaffId: args.staffId,
      closedReason: args.reason,
    },
  });
  await revokeInvite(tx, circleId, now);
  const members = circle.members.map((m) => m.userId);
  if (members.length) {
    await notify(tx, {
      kind: 'circleClosed',
      to: members,
      params: { circleName: circle.name },
      now,
    });
  }
  return { notified: members.length };
}

/**
 * Takes a member out of the circle. The member-removal path (`removeMemberInTx`: `leftAt`,
 * the invite code renewed so the code they know stops working, a `memberRemoved` inbox
 * item), with staff allowed to remove anyone. The owner too: they leave the way
 * `departCircle` leaves (the oldest admin, then the oldest member, takes over and is
 * told; the last one out deletes the circle), then the code is renewed and they get the
 * same inbox item. Not in the circle → `404 MEMBER_NOT_FOUND`; closed → `409 CIRCLE_CLOSED`.
 */
export async function removeMemberByStaff(
  tx: Prisma.TransactionClient,
  args: { circleId: string; userId: string; now: Date },
): Promise<{
  wasOwner: boolean;
  newOwnerId: string | null;
  circleDeleted: boolean;
}> {
  const { circleId, userId, now } = args;
  await lockOpenCircleForStaff(tx, circleId);
  const target = await activeMember(tx, circleId, userId);
  if (target.badge !== CircleBadge.OWNER) {
    await removeMemberInTx(tx, {
      circleId,
      memberRowId: target.id,
      userId,
      now,
    });
    return { wasOwner: false, newOwnerId: null, circleDeleted: false };
  }

  const name = await circleName(tx, circleId);
  const result = await departCircle(tx, {
    circleId,
    userId,
    circleName: name,
    now,
  });
  if (!result.circleDeleted) {
    await revokeInvite(tx, circleId, now);
    await issueInvite(tx, circleId, now);
  }
  await notify(tx, {
    kind: 'memberRemoved',
    to: userId,
    params: { circleName: name },
    now,
  });
  return {
    wasOwner: true,
    newOwnerId: result.newOwnerId,
    circleDeleted: result.circleDeleted,
  };
}

/**
 * Hands the circle to another member ("when an owner disappears"). The new owner must be
 * in the circle (`404 MEMBER_NOT_FOUND`). The old owner stays as a plain member (no
 * badge: staff often step in because of them; the new owner can make them an admin). The
 * new owner is told (`circleOwner`, "The Lamba team made you the owner") and so is the old
 * one (`circleOwnerChanged`, "<circle> has a new owner"; never the reason). Already the
 * owner: nothing changes (`changed: false`) and nobody is told.
 */
export async function transferCircleByStaff(
  tx: Prisma.TransactionClient,
  args: { circleId: string; newOwnerId: string; now: Date },
): Promise<{ changed: boolean; previousOwnerId: string | null }> {
  const { circleId, newOwnerId, now } = args;
  await lockOpenCircleForStaff(tx, circleId);
  const target = await activeMember(tx, circleId, newOwnerId);
  const owner = await tx.circleMember.findFirst({
    where: { circleId, leftAt: null, badge: CircleBadge.OWNER },
    select: { id: true, userId: true },
  });
  if (target.badge === CircleBadge.OWNER) {
    return { changed: false, previousOwnerId: owner?.userId ?? null };
  }
  // The old owner first: one OWNER per circle among current members (a partial unique index).
  if (owner) {
    await tx.circleMember.update({
      where: { id: owner.id },
      data: { badge: null },
    });
  }
  await tx.circleMember.update({
    where: { id: target.id },
    data: { badge: CircleBadge.OWNER },
  });
  const name = await circleName(tx, circleId);
  // Two people are told by two `notify` calls: take both sync locks first, in order, as one
  // `notify` would (re-entrant), so this can't deadlock with a notify to both.
  for (const userId of [newOwnerId, owner?.userId ?? newOwnerId].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(userId)}))`;
  }
  await notify(tx, {
    kind: 'circleOwner',
    to: newOwnerId,
    params: { circleId, circleName: name, byStaff: true },
    now,
  });
  // The old owner is told too (never why): their circle changed hands.
  if (owner) {
    const newOwner = await tx.user.findUniqueOrThrow({
      where: { id: newOwnerId },
      select: { name: true },
    });
    await notify(tx, {
      kind: 'circleOwnerChanged',
      to: owner.userId,
      params: { circleId, circleName: name, newOwnerName: newOwner.name },
      now,
    });
  }
  return { changed: true, previousOwnerId: owner?.userId ?? null };
}
