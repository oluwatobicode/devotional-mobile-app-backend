import { ApiProperty } from '@nestjs/swagger';
import { z } from 'zod';
import { isLocalDate } from '../../../common/utils/dates';
import { safeString } from '../../../common/utils/no-nul';
import { WORD_FEEDBACK_KINDS } from '../../../types/word-of-the-day.types';

// GET /v1/me/word-of-the-day?date=YYYY-MM-DD; no date = the user's today
export const wordQuerySchema = z.object({
  date: z
    .string()
    .refine(isLocalDate, 'Send the date as YYYY-MM-DD.')
    .optional(),
});
export type WordQuery = z.output<typeof wordQuerySchema>;

// POST /v1/me/word-of-the-day/feedback
export const wordFeedbackSchema = z.object({
  verseId: safeString().trim().min(1).max(40),
  kind: z.enum(
    WORD_FEEDBACK_KINDS,
    `kind is one of ${WORD_FEEDBACK_KINDS.join(', ')}.`,
  ),
});
export type WordFeedbackInput = z.output<typeof wordFeedbackSchema>;

// ─── Swagger shapes (documentation only) ──

class WordOfTheDayDto {
  @ApiProperty({ example: '2026-12-16' })
  date!: string;
  @ApiProperty({ example: 'PHP.4.6-7' })
  verseId!: string;
  @ApiProperty({ example: 'Philippians 4:6–7' })
  ref!: string;
  @ApiProperty({ example: 'PHP' })
  book!: string;
  @ApiProperty({ example: 4 })
  chapter!: number;
  @ApiProperty({ example: 6 })
  verse!: number;
  @ApiProperty({ type: Number, nullable: true, example: 7 })
  verseEnd!: number | null;
  @ApiProperty({ example: 'Be careful for nothing; but in every thing…' })
  text!: string;
  @ApiProperty({ example: 'KJV' })
  translation!: 'KJV';
  @ApiProperty({ example: 'Worry and prayer pull in opposite directions…' })
  thought!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    example: "Because you've been praying about God's provision this week.",
  })
  reason!: string | null;
  @ApiProperty({ enum: ['personal', 'shared'] })
  source!: 'personal' | 'shared';
}

export class WordOfTheDayResponseDto {
  @ApiProperty({ type: WordOfTheDayDto })
  data!: WordOfTheDayDto;
}

export class WordFeedbackBodyDto {
  @ApiProperty({ example: 'PHP.4.6-7' })
  verseId!: string;
  @ApiProperty({ enum: WORD_FEEDBACK_KINDS })
  kind!: string;
}
