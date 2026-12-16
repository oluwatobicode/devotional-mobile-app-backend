import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import { REPORT_NOTE_MAX, REPORT_REASONS } from '../report-rules';

const TARGET_MESSAGE = 'Please choose what to report.';

/**
 * POST /v1/reports. `targetId` is the testimony's, request's, circle's or person's id (any
 * text up to 64 characters; anything that isn't a real id is simply not found). `reason`
 * defaults to `other`; `note` is trimmed, and an empty one is no note. Messages never repeat
 * the note. Unknown keys are dropped.
 */
export const createReportSchema = z.object({
  targetType: z.enum(['testimony', 'request', 'circle', 'user'], {
    error: TARGET_MESSAGE,
  }),
  targetId: z
    .string(TARGET_MESSAGE)
    .regex(/^[A-Za-z0-9_-]{1,64}$/, TARGET_MESSAGE),
  reason: z
    .enum(REPORT_REASONS, {
      error: 'Please choose spam, abuse, inappropriate or other.',
    })
    .default('other'),
  note: z
    .string('Please write your note as text.')
    .trim()
    .max(
      REPORT_NOTE_MAX,
      `Please keep your note under ${REPORT_NOTE_MAX} characters.`,
    )
    .optional()
    .transform((note) => note || undefined),
});
export type CreateReportInput = z.output<typeof createReportSchema>;

// ─── Swagger shapes (documentation only) ──

export class CreateReportBodyDto {
  @ApiProperty({ enum: ['testimony', 'request', 'circle', 'user'] })
  targetType!: string;
  @ApiProperty({
    description: 'The testimony, request, circle or person (user id)',
    format: 'uuid',
  })
  targetId!: string;
  @ApiPropertyOptional({ enum: REPORT_REASONS, default: 'other' })
  reason?: string;
  @ApiPropertyOptional({
    maxLength: REPORT_NOTE_MAX,
    description: 'Encrypted; only staff read it',
  })
  note?: string;
}

export class ReportReceiptDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty({ enum: ['testimony', 'request', 'circle', 'user'] })
  targetType!: string;
  @ApiProperty()
  targetId!: string;
  @ApiProperty({ enum: REPORT_REASONS })
  reason!: string;
  @ApiProperty({ enum: ['open'] })
  status!: string;
  @ApiProperty({ example: '2026-12-15T07:30:00.000Z' })
  createdAt!: string;
}

export class ReportReceiptResponseDto {
  @ApiProperty({ type: ReportReceiptDto })
  data!: ReportReceiptDto;
}
