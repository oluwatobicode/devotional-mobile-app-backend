import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';

/** Items per page of GET /v1/me/inbox. */
export const INBOX_PAGE_DEFAULT = 20;
export const INBOX_PAGE_MAX = 50;

const CURSOR_MESSAGE = 'That page link has expired. Please refresh.';

/** Where a page ends: the last item's `createdAt` and `id` (newest first, id breaks ties). */
export interface InboxCursor {
  createdAt: Date;
  id: string;
}

/** Opaque to the app: base64url of `{ t, i }`. */
export function encodeInboxCursor(cursor: InboxCursor): string {
  return Buffer.from(
    JSON.stringify({ t: cursor.createdAt.toISOString(), i: cursor.id }),
  ).toString('base64url');
}

const cursorShape = z.object({
  t: z.iso.datetime(),
  i: z.string().min(1).max(64),
});

export function decodeInboxCursor(raw: string): InboxCursor | null {
  try {
    const parsed = cursorShape.safeParse(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')),
    );
    return parsed.success
      ? { createdAt: new Date(parsed.data.t), id: parsed.data.i }
      : null;
  } catch {
    return null;
  }
}

/** GET /v1/me/inbox?cursor=…&limit=…. Unknown keys are dropped. */
export const inboxQuerySchema = z.object({
  cursor: z
    .string()
    .max(200, CURSOR_MESSAGE)
    .transform((raw, ctx) => {
      const cursor = decodeInboxCursor(raw);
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
    .min(1, `Ask for 1 to ${INBOX_PAGE_MAX} items.`)
    .max(INBOX_PAGE_MAX, `Ask for 1 to ${INBOX_PAGE_MAX} items.`)
    .default(INBOX_PAGE_DEFAULT),
});
export type InboxQuery = z.output<typeof inboxQuerySchema>;

// ─── Swagger shapes (documentation only) ──

class InboxAvatarDto {
  @ApiProperty({ example: 'B' })
  letter!: string;
  @ApiProperty({ example: 'bg-track-bible' })
  color!: string;
}

export class InboxItemDto {
  @ApiProperty({ example: 'srv-0b6f0c1e-2f7a-4c1b-9d55-6f1f6d1d9a10' })
  id!: string;
  @ApiProperty({ example: 'Bisi nudged you' })
  title!: string;
  @ApiProperty({
    example: 'Family prayer altar · Day 8. Your 30 minutes are waiting.',
  })
  body!: string;
  @ApiProperty({ example: '/circles/2c1d…' })
  href!: string;
  @ApiPropertyOptional({ enum: ['badge', 'answered', 'sermon', 'streak'] })
  icon?: string;
  @ApiPropertyOptional({ type: InboxAvatarDto })
  avatar?: InboxAvatarDto;
  @ApiPropertyOptional({ enum: ['invite'] })
  kind?: 'invite';
  @ApiProperty({ example: '2026-12-15T07:30:00.000Z' })
  createdAt!: string;
  @ApiProperty({ example: false })
  read!: boolean;
}

class InboxPageDto {
  @ApiProperty({ type: [InboxItemDto] })
  items!: InboxItemDto[];
  @ApiProperty({
    type: String,
    nullable: true,
    example: 'eyJ0IjoiMjAyNi0xMi0xNVQwNzozMDowMC4wMDBaIiwiaSI6InNydi0xIn0',
  })
  nextCursor!: string | null;
}

export class InboxPageResponseDto {
  @ApiProperty({ type: InboxPageDto })
  data!: InboxPageDto;
}
