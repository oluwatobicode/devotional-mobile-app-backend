import { HttpStatus } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { StaffContext } from '../../../common/types/request.types';
import type { Prisma } from '../../../generated/prisma/client';
import { StaffRole } from '../../../generated/prisma/enums';

// staff rules: never on yourself; staff targets need super admin; keep one super admin

// Serializes changes to staff accounts (role, suspension, deletion). Taken first.
export async function lockStaffRoles(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('staff-roles'))`;
}

export const staffSelfAction = () =>
  new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_SELF_ACTION);

export const staffRoleRequired = () =>
  new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_ROLE_REQUIRED);

// Refuses a non-super-admin acting on a staff member's account.
export function assertMayActOnAccount(
  actorRole: StaffRole,
  target: { staffRole: StaffRole | null },
): void {
  if (target.staffRole && actorRole !== StaffRole.SUPER_ADMIN) {
    throw staffRoleRequired();
  }
}

// re-read the actor's role under lockStaffRoles; the guard's read is stale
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

// refuse a change that would leave no active super admin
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
