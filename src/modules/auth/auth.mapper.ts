import type { User } from '../../generated/prisma/client';
import type { AppUser } from '../../types/auth.types';

export type AppUserFields = Pick<
  User,
  'id' | 'name' | 'email' | 'emailVerifiedAt' | 'createdAt' | 'campus'
>;

export const APP_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  emailVerifiedAt: true,
  createdAt: true,
  campus: true,
} as const satisfies Record<keyof AppUserFields, true>;

export function toAppUser(user: AppUserFields): AppUser {
  const result: AppUser = {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerifiedAt !== null,
    joinedAt: user.createdAt.toISOString(),
  };
  if (user.campus) result.campus = user.campus;
  return result;
}
