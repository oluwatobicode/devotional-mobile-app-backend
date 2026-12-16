import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse } from '@nestjs/swagger';
import { StaffRole } from '../../../generated/prisma/enums';

export const STAFF_ROLES_KEY = 'staffRoles';

/** Every staff role (for `@AnyStaff()`). */
export const ALL_STAFF_ROLES: readonly StaffRole[] = Object.values(StaffRole);

/**
 * The staff roles allowed on a `/v1/admin/*` route (or a whole controller;
 * the route's own wins). `SUPER_ADMIN` is always allowed (docs/backend.md
 * section 19: "everything"), so `@Staff('MODERATOR')` means moderators and
 * super admins.
 *
 * Default deny: an admin route with no `@Staff()` / `@AnyStaff()` at all is
 * for super admins only, and a route with an empty list likewise. Roles are
 * checked by AdminGuard against the database on every request.
 *
 *   @Staff('MODERATOR', 'SUPPORT')
 *   @Get('users/:id') …
 */
export const Staff = (...roles: StaffRole[]) =>
  applyDecorators(
    SetMetadata(STAFF_ROLES_KEY, roles),
    ApiBearerAuth(),
    ApiForbiddenResponse({
      description: `STAFF_ROLE_REQUIRED unless SUPER_ADMIN${roles.length ? ` or ${roles.join(', ')}` : ''}; NOT_STAFF when the caller is no longer staff`,
    }),
  );

/** Any staff member (e.g. `GET /admin/me`, sign out). */
export const AnyStaff = () => Staff(...ALL_STAFF_ROLES);

/** Whether `role` may use a route allowing `allowed` (see `Staff`). */
export function staffRoleAllowed(
  role: StaffRole,
  allowed: readonly StaffRole[] | undefined,
): boolean {
  return role === StaffRole.SUPER_ADMIN || (allowed ?? []).includes(role);
}
