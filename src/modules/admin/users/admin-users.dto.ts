import { z } from 'zod';
import { StaffRole } from '../../../generated/prisma/enums';
import { UUID_PATTERN } from '../../circles/shared-text';
import {
  booleanQuery,
  limitField,
  searchField,
  timeIdCursor,
} from '../content/admin-page';

/**
 * Staff panel users (block 5.4). Ids in the path are checked by the service (anything
 * that isn't a UUID is `404 USER_NOT_FOUND`, like an unknown one).
 */

/** `GET /v1/admin/users?q=&suspended=&staff=&cursor=&limit=`: newest first. */
export const adminUserListSchema = z.object({
  /** Part of an email or name (any case), or a whole user id. */
  q: searchField,
  suspended: booleanQuery.optional(),
  staff: booleanQuery.optional(),
  cursor: timeIdCursor,
  limit: limitField,
});
export type AdminUserListQuery = z.output<typeof adminUserListSchema>;

/** Why staff did it: kept in the audit log only, never shown to the user. */
export const reasonField = z
  .string({ error: 'Please give a reason.' })
  .trim()
  .min(1, 'Please give a reason.')
  .max(500, 'Keep the reason to 500 characters.');

/** `POST /users/:id/suspend`, `DELETE /users/:id`. */
export const reasonSchema = z.object({ reason: reasonField }).strict();
export type ReasonInput = z.output<typeof reasonSchema>;

/** `POST /users/:id/unsuspend`: a reason is optional. */
export const optionalReasonSchema = z
  .object({ reason: reasonField.optional() })
  .strict()
  .optional()
  .transform((v) => v ?? {});
export type OptionalReasonInput = z.output<typeof optionalReasonSchema>;

/** `PATCH /users/:id/staff-role`: a role, or `null` to remove staff access. */
export const staffRoleSchema = z
  .object({
    role: z
      .enum(StaffRole, { error: 'Pick a staff role, or null.' })
      .nullable(),
  })
  .strict();
export type StaffRoleInput = z.output<typeof staffRoleSchema>;

export const isUuid = (id: string) => UUID_PATTERN.test(id);
