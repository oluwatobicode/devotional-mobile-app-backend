import { HttpStatus } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { StaffContext } from '../../../common/types/request.types';
import type { Prisma } from '../../../generated/prisma/client';
import { StaffRole } from '../../../generated/prisma/enums';

/**
 * Who may act on whose account in the staff panel (block 5.4):
 *
 * - **Nobody on themselves** for suspend, delete and staff-role changes
 *   (`403 STAFF_SELF_ACTION`): you can't lock yourself out or demote yourself.
 * - **Only a super admin acts on a staff member's account** (sign out, suspend,
 *   unsuspend, delete) → `403 STAFF_ROLE_REQUIRED` for anyone else (backend.md §19:
 *   moderators handle users, "no deletes of staff"; support can't sign out a super admin).
 * - **At least one active super admin** (staff role `SUPER_ADMIN`, not suspended) is
 *   always left (`409 LAST_SUPER_ADMIN`) after a demotion, suspension or deletion.
 *
 * Changes to staff accounts run under one advisory lock (`lockStaffRoles`), and the actor
 * is read again under it, so two super admins demoting or suspending each other at the
 * same moment can't both pass and leave nobody in charge.
 */

/** Serializes changes to staff accounts (role, suspension, deletion). Taken first. */
export async function lockStaffRoles(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('staff-roles'))`;
}

export const staffSelfAction = () =>
  new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_SELF_ACTION);

export const staffRoleRequired = () =>
  new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_ROLE_REQUIRED);

/** Refuses a non-super-admin acting on a staff member's account. */
export function assertMayActOnAccount(
  actorRole: StaffRole,
  target: { staffRole: StaffRole | null },
): void {
  if (target.staffRole && actorRole !== StaffRole.SUPER_ADMIN) {
    throw staffRoleRequired();
  }
}

/**
 * The actor's role read again inside the transaction (after `lockStaffRoles`): the
 * guard's read is from before the lock. No longer staff → `403 NOT_STAFF`; suspended
 * meanwhile → `403 ACCOUNT_SUSPENDED`.
 */
export async function actorRoleInTx(
  tx: Prisma.TransactionClient,
  staff: StaffContext,
): Promise<StaffRole> {
  const actor = await tx.user.findUnique({
    where: { id: staff.userId },
    select: { staffRole: true, suspendedAt: true },
  });
  if (!actor?.staffRole) {
    throw new AppException(HttpStatus.FORBIDDEN, ERROR.NOT_STAFF);
  }
  if (actor.suspendedAt) {
    throw new AppException(HttpStatus.FORBIDDEN, ERROR.ACCOUNT_SUSPENDED);
  }
  return actor.staffRole;
}

/**
 * Refuses a change that would leave no active super admin: `targetId` is an active super
 * admin about to stop being one (demoted, suspended or deleted).
 */
export async function assertNotLastSuperAdmin(
  tx: Prisma.TransactionClient,
  targetId: string,
): Promise<void> {
  const others = await tx.user.count({
    where: {
      staffRole: StaffRole.SUPER_ADMIN,
      suspendedAt: null,
      id: { not: targetId },
    },
  });
  if (others === 0) {
    throw new AppException(HttpStatus.CONFLICT, ERROR.LAST_SUPER_ADMIN);
  }
}
