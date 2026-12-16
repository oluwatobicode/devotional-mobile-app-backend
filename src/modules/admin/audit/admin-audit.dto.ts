import { z } from 'zod';
import { UUID_PATTERN } from '../../circles/shared-text';
import { limitField, timeIdCursor } from '../content/admin-page';

const text = (max: number, message: string) =>
  z.string().trim().min(1, message).max(max, message).optional();

// `GET /v1/admin/audit`: newest first, keyset pages
export const adminAuditListSchema = z
  .object({
    actor: z
      .string()
      .regex(UUID_PATTERN, 'Choose a staff member by id.')
      .transform((v) => v.toLowerCase())
      .optional(),
    action: text(200, 'Give an action like `report.hide`.'),
    targetType: text(50, 'Give a target type like `user`.'),
    targetId: text(200, 'Give a target id.'),
    from: z.iso.datetime({ error: 'Give `from` as an ISO time.' }).optional(),
    to: z.iso.datetime({ error: 'Give `to` as an ISO time.' }).optional(),
    cursor: timeIdCursor,
    limit: limitField,
  })
  .refine((q) => !q.from || !q.to || new Date(q.from) <= new Date(q.to), {
    message: '`from` must be before `to`.',
    path: ['from'],
  });
export type AdminAuditListQuery = z.output<typeof adminAuditListSchema>;
