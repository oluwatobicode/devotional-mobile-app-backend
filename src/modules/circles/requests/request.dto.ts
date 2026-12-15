import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import { pointIdField } from '../testimonies/testimony.dto';

/** The app's "Ask for prayer" sheet (`MAX_LENGTH` in `circles/[id]/ask.tsx`). */
export const REQUEST_TEXT_MAX = 200;

const TEXT_MESSAGE = 'Please say what we should pray for.';

/**
 * POST /v1/circles/:id/requests: the app's `askForPrayer(id, text, pointId?)`. The text is
 * trimmed, like the app does. Messages never repeat the text. Unknown keys are dropped.
 */
export const createRequestSchema = z.object({
  text: z
    .string(TEXT_MESSAGE)
    .trim()
    .min(1, TEXT_MESSAGE)
    .max(
      REQUEST_TEXT_MAX,
      `Please keep your request under ${REQUEST_TEXT_MAX} characters.`,
    ),
  pointId: pointIdField.optional(),
});
export type CreateRequestInput = z.infer<typeof createRequestSchema>;

// ─── Swagger shapes (documentation only) ──

export class CreateRequestBodyDto {
  @ApiProperty({
    example: 'Please pray for my exams on Friday.',
    maxLength: REQUEST_TEXT_MAX,
  })
  text!: string;
  @ApiPropertyOptional({
    example: '1734250000000',
    description: 'The prayer point it was shared from',
  })
  pointId?: string;
}

export class CircleRequestDto {
  @ApiProperty({ example: '0b6f…' })
  id!: string;
  @ApiProperty({ description: 'The asker’s user id' })
  memberId!: string;
  @ApiProperty({ example: 'Please pray for my exams on Friday.' })
  text!: string;
  @ApiProperty({ example: '2026-12-15T07:30:00.000Z' })
  createdAt!: string;
  @ApiProperty({ example: 4 })
  prayedCount!: number;
  @ApiPropertyOptional({
    example: '2026-12-15',
    description: 'The last day you prayed for it, on your calendar',
  })
  prayedByMe?: string;
  @ApiPropertyOptional({ example: '2026-12-16T09:00:00.000Z' })
  answeredAt?: string;
  @ApiPropertyOptional({ description: 'Only on your own requests' })
  pointId?: string;
}

export class CircleRequestResponseDto {
  @ApiProperty({ type: CircleRequestDto })
  data!: CircleRequestDto;
}

class CircleRequestPageDto {
  @ApiProperty({ type: [CircleRequestDto] })
  items!: CircleRequestDto[];
  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

export class CircleRequestPageResponseDto {
  @ApiProperty({ type: CircleRequestPageDto })
  data!: CircleRequestPageDto;
}
