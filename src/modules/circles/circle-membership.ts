import { CircleBadge, type Prisma } from '../../generated/prisma/client';
import { notify } from '../notifications/notifications.service';
import { deleteCircleWithReports } from '../reports/report-cleanup';
import { issueInvite, revokeInvite } from './invite-code';

// lock order: user circles lock → circle row locks (by id) → notify sync locks

// per-user advisory lock for the 20-circle cap; always before circle locks
export async function lockUserCircles(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`circles:${userId}`}))`;
}

// lock the circle row; false if missing or closed by staff
export async function lockCircle(
  tx: Prisma.TransactionClient,
  circleId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Circle" WHERE id = ${circleId} AND "deletedAt" IS NULL FOR UPDATE`;
  return rows.length === 1;
}

// Members still in the circle, oldest first (`joinedAt`, then id).
const activeMembers = (tx: Prisma.TransactionClient, circleId: string) =>
  tx.circleMember.findMany({
    where: { circleId, leftAt: null },
    orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, userId: true, badge: true },
  });

// heir: oldest admin, then oldest member; members oldest first
export function heirOf<T extends { badge: CircleBadge | null }>(
  members: T[],
): T | undefined {
  return members.find((m) => m.badge === CircleBadge.ADMIN) ?? members[0];
}

export interface DepartResult {
  // The person was in the circle (and now isn't).
  left: boolean;
  // They were the last one, so the circle was deleted.
  circleDeleted: boolean;
  // Who owns the circle now, if it changed.
  newOwnerId: string | null;
}

// leave: set leftAt; last out deletes; no owner → heir becomes owner
export async function departCircle(
  tx: Prisma.TransactionClient,
  args: { circleId: string; userId: string; circleName: string; now: Date },
): Promise<DepartResult> {
  const { circleId, userId, now } = args;
  const { count } = await tx.circleMember.updateMany({
    where: { circleId, userId, leftAt: null },
    data: { leftAt: now, badge: null },
  });
  if (count === 0) {
    return { left: false, circleDeleted: false, newOwnerId: null };
  }

  const rest = await activeMembers(tx, circleId);
  if (rest.length === 0) {
    await deleteCircleWithReports(tx, circleId);
    return { left: true, circleDeleted: true, newOwnerId: null };
  }
  if (rest.some((m) => m.badge === CircleBadge.OWNER)) {
    return { left: true, circleDeleted: false, newOwnerId: null };
  }

  const heir = heirOf(rest)!;
  await tx.circleMember.update({
    where: { id: heir.id },
    data: { badge: CircleBadge.OWNER },
  });
  await notify(tx, {
    kind: 'circleOwner',
    to: heir.userId,
    params: { circleId, circleName: args.circleName },
    now,
  });
  return { left: true, circleDeleted: false, newOwnerId: heir.userId };
}

// remove a member: leftAt, renew invite code, memberRemoved inbox item
export async function removeMemberInTx(
  tx: Prisma.TransactionClient,
  args: { circleId: string; memberRowId: string; userId: string; now: Date },
): Promise<void> {
  const { circleId, now } = args;
  await tx.circleMember.update({
    where: { id: args.memberRowId },
    data: { leftAt: now, badge: null },
  });
  // their join code dies with their place
  await revokeInvite(tx, circleId, now);
  await issueInvite(tx, circleId, now);
  const circle = await tx.circle.findUniqueOrThrow({
    where: { id: circleId },
    select: { name: true },
  });
  await notify(tx, {
    kind: 'memberRemoved',
    to: args.userId,
    params: { circleName: circle.name },
    now,
  });
}

// account deletion: leave every circle the departCircle way
export async function handOverCirclesOf(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date = new Date(),
): Promise<DepartResult[]> {
  // Same order as joining: the person's circle lock first, then each circle (by id).
  await lockUserCircles(tx, userId);
  const memberships = await tx.circleMember.findMany({
    where: { userId, leftAt: null, circle: { deletedAt: null } },
    orderBy: { circleId: 'asc' },
    select: { circleId: true, circle: { select: { name: true } } },
  });
  // lock every circle first, then depart: notify mid-way could deadlock
  const locked: typeof memberships = [];
  for (const m of memberships) {
    if (await lockCircle(tx, m.circleId)) locked.push(m);
  }
  const results: DepartResult[] = [];
  for (const m of locked) {
    results.push(
      await departCircle(tx, {
        circleId: m.circleId,
        userId,
        circleName: m.circle.name,
        now,
      }),
    );
  }
  return results;
}
