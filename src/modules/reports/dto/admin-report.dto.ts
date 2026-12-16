import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import {
  decodeInboxCursor,
  encodeInboxCursor,
} from '../../notifications/dto/inbox.dto';
import { UUID_PATTERN } from '../../circles/shared-text';

export const REPORT_PAGE_DEFAULT = 50;
export const REPORT_PAGE_MAX = 100;

const CURSOR_MESSAGE = 'That page link has expired. Please refresh.';
const TARGET_TYPES = ['testimony', 'request', 'circle', 'user'] as const;

/** Where a page of report groups ends: the group's newest report, then its item. */
export interface ReportGroupCursor {
  lastAt: Date;
  targetType: string;
  targetId: string;
}

export const encodeReportCursor = (c: ReportGroupCursor): string =>
  encodeInboxCursor({
    createdAt: c.lastAt,
    id: `${c.targetType}:${c.targetId}`,
  });

function decodeReportCursor(raw: string): ReportGroupCursor | null {
  const c = decodeInboxCursor(raw);
  const [targetType, targetId, ...rest] = c?.id.split(':') ?? [];
  if (!c || rest.length || !targetType || !targetId) return null;
  return { lastAt: c.createdAt, targetType, targetId };
}

/** `GET /v1/admin/reports?status=open&targetType=testimony&cursor=&limit=`. */
export const listReportsQuerySchema = z.object({
  status: z
    .enum(['open', 'actioned', 'dismissed', 'OPEN', 'ACTIONED', 'DISMISSED'], {
      error: 'Status is open, actioned or dismissed.',
    })
    .transform((s) => s.toLowerCase() as 'open' | 'actioned' | 'dismissed')
    .default('open'),
  targetType: z
    .enum(TARGET_TYPES, {
      error: 'Type is testimony, request, circle or user.',
    })
    .optional(),
  cursor: z
    .string()
    .max(300, CURSOR_MESSAGE)
    .transform((raw, ctx) => {
      const cursor = decodeReportCursor(raw);
      if (!cursor) {
        ctx.addIssue({ code: 'custom', message: CURSOR_MESSAGE });
        return z.NEVER;
      }
      return cursor;
    })
    .optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1, `Ask for 1 to ${REPORT_PAGE_MAX} items.`)
    .max(REPORT_PAGE_MAX, `Ask for 1 to ${REPORT_PAGE_MAX} items.`)
    .default(REPORT_PAGE_DEFAULT),
});
export type ListReportsQuery = z.output<typeof listReportsQuerySchema>;

const uuid = (message: string) =>
  z
    .string(message)
    .regex(UUID_PATTERN, message)
    .transform((s) => s.toLowerCase());

/** Actions that close a circle or suspend someone need a reason (as in 5.4's routes). */
const NEEDS_REASON = new Set(['close_circle', 'suspend_user']);

/**
 * `POST /v1/admin/reports/:id/action`. What the action touches comes from the report where
 * it can (a testimony's or request's circle and author, the reported circle or person);
 * `circleId` / `userId` fill what it can't: which circle to remove a reported person from
 * (or close), which member of a reported circle to remove or suspend. `reason` (staff's
 * words, kept in the audit log and on a closed circle) is required to close or suspend.
 */
export const moderationActionSchema = z
  .object({
    action: z.enum(
      ['hide', 'unhide', 'remove_member', 'close_circle', 'suspend_user'],
      {
        error:
          'Action is hide, unhide, remove_member, close_circle or suspend_user.',
      },
    ),
    circleId: uuid('Please choose a circle.').optional(),
    userId: uuid('Please choose a person.').optional(),
    reason: z
      .string({ error: 'Please give a reason.' })
      .trim()
      .min(1, 'Please give a reason.')
      .max(500, 'Keep the reason to 500 characters.')
      .optional(),
  })
  .refine((b) => !NEEDS_REASON.has(b.action) || b.reason !== undefined, {
    message: 'Please give a reason.',
  });
export type ModerationActionInput = z.output<typeof moderationActionSchema>;

// ─── Swagger shapes (documentation only) ──

export class ModerationActionBodyDto {
  @ApiProperty({
    enum: ['hide', 'unhide', 'remove_member', 'close_circle', 'suspend_user'],
  })
  action!: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'remove_member / close_circle on a reported person: which circle',
  })
  circleId?: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'remove_member / suspend_user on a reported circle: which member',
  })
  userId?: string;
  @ApiPropertyOptional({
    maxLength: 500,
    description: 'Required for close_circle and suspend_user',
  })
  reason?: string;
}
