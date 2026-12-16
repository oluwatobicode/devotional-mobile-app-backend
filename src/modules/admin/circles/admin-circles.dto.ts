import { z } from 'zod';
import { UUID_PATTERN } from '../../circles/shared-text';
import {
  booleanQuery,
  limitField,
  searchField,
  timeIdCursor,
} from '../content/admin-page';
import { reasonField } from '../users/admin-users.dto';

/** `GET /v1/admin/circles?q=&closed=&cursor=&limit=`: newest first. */
export const adminCircleListSchema = z.object({
  /** Part of the name (any case), a whole circle id, or an invite code (any spelling). */
  q: searchField,
  closed: booleanQuery.optional(),
  cursor: timeIdCursor,
  limit: limitField,
});
export type AdminCircleListQuery = z.output<typeof adminCircleListSchema>;

/** `POST /circles/:id/close { reason }`: kept on the circle (`closedReason`), never shown to members. */
export const closeCircleSchema = z.object({ reason: reasonField }).strict();
export type CloseCircleInput = z.output<typeof closeCircleSchema>;

/** `POST /circles/:id/transfer { userId }`: a current member. */
export const transferCircleSchema = z
  .object({
    userId: z
      .string({ error: 'Please choose a member.' })
      .regex(UUID_PATTERN, 'Please choose a member.')
      .transform((v) => v.toLowerCase()),
  })
  .strict();
export type TransferCircleInput = z.output<typeof transferCircleSchema>;
