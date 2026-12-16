import { CircleBadge, type Prisma } from '../../generated/prisma/client';
import { notify } from '../notifications/notifications.service';
import { deleteCircleWithReports } from '../reports/report-cleanup';
import { issueInvite, revokeInvite } from './invite-code';

/**
 * Membership changes shared by leaving, removing, joining and account deletion
 * (block 4.5). Plain functions on a transaction, so account deletion (UsersModule) can
 * run them inside its own transaction without depending on CirclesModule.
 *
 * **Locks.** Anything that changes who is in a circle takes the circle's row lock
 * (`lockCircle`, `SELECT … FOR UPDATE`): joins, leaves, removals, role and badge
 * changes, renewing the code and deleting. Seat counts and the owner are read under it,
 * so two people can't take the last seat and a circle never ends up with two owners or
 * none. Joining (and account deletion) also take the person's `lockUserCircles` lock for
 * the 20-circle cap, **always before** any circle lock, so the two kinds of lock are
 * always taken in the same order and can't deadlock. Several circles are locked in id
 * order. `notify` then takes recipients' sync locks, a third kind nobody holds while
 * waiting for a circle.
 */

/**
 * Serializes one user's circle joins and creates (a transaction-scoped
 * advisory lock), so two requests at once can't both pass the
 * MAX_CIRCLES_PER_USER check. Taken by create, join and account deletion,
 * always before any circle lock.
 */
export async function lockUserCircles(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`circles:${userId}`}))`;
}

/**
 * Locks the circle's row until the transaction ends. `false` if it doesn't exist or was
 * closed by staff (`deletedAt`).
 */
export async function lockCircle(
  tx: Prisma.TransactionClient,
  circleId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Circle" WHERE id = ${circleId} AND "deletedAt" IS NULL FOR UPDATE`;
  return rows.length === 1;
}

/** Members still in the circle, oldest first (`joinedAt`, then id). */
const activeMembers = (tx: Prisma.TransactionClient, circleId: string) =>
  tx.circleMember.findMany({
    where: { circleId, leftAt: null },
    orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, userId: true, badge: true },
  });

/**
 * Who takes over a circle (docs/backend.md §8): the oldest admin, then the oldest
 * member. `members` must be oldest first.
 */
export function heirOf<T extends { badge: CircleBadge | null }>(
  members: T[],
): T | undefined {
  return members.find((m) => m.badge === CircleBadge.ADMIN) ?? members[0];
}

export interface DepartResult {
  /** The person was in the circle (and now isn't). */
  left: boolean;
  /** They were the last one, so the circle was deleted. */
  circleDeleted: boolean;
  /** Who owns the circle now, if it changed. */
  newOwnerId: string | null;
}

/**
 * Takes `userId` out of the circle (leave, or account deletion): their row gets `leftAt`
 * and loses its badge. Then, under the circle lock the caller already holds:
 * - nobody left → the circle is deleted (everything in it cascades);
 * - no owner left (they were the owner) → the oldest admin, else the oldest member,
 *   becomes the owner and gets a `circleOwner` notification.
 *
 * The row is kept with `leftAt` (not deleted) so rejoining with a new code revives it.
 */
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

/**
 * Takes someone else out of the circle (block 4.5, Phase 4 fix C): their row gets `leftAt`
 * and loses its badge, the circle's invite code is renewed (the code the removed person
 * knows stops working at once), and they get a `memberRemoved` inbox item. The caller holds
 * the circle's row lock and has already decided the removal is allowed (a circle manager in
 * 4.5, staff in 5.5); never the owner (the circle would have none).
 */
export async function removeMemberInTx(
  tx: Prisma.TransactionClient,
  args: { circleId: string; memberRowId: string; userId: string; now: Date },
): Promise<void> {
  const { circleId, now } = args;
  await tx.circleMember.update({
    where: { id: args.memberRowId },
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
  await notify(tx, {
    kind: 'memberRemoved',
    to: args.userId,
    params: { circleName: circle.name },
    now,
  });
}

/**
 * Account deletion (docs/backend.md §16 step 2), inside the deletion's transaction,
 * before the user row goes: every circle the user is in is left the way `departCircle`
 * leaves it, so an owner's circle passes to the oldest admin, then the oldest member,
 * and a circle where they were alone is deleted. Their member rows then cascade with the
 * user row.
 */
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
  // Every circle lock first, then the departures. `departCircle` can `notify` a new owner
  // (their sync lock); holding that while waiting for the next circle could deadlock with
  // a post in that circle that holds its lock and waits for the same person's sync lock.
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
