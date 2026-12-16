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

// staff circle actions; lock order: user circles → circle → notify sync locks

// lock for staff: closed is 409 CIRCLE_CLOSED, missing is 404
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

// staff close: soft delete, members told (never the reason); caller clears board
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

// staff remove a member, owner included (heir takes over)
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

// staff transfer ownership; both told, never the reason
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
  // take both sync locks in order first so two notifies can't deadlock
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
