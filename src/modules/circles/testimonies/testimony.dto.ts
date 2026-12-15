import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';

/**
 * Limits from the app: "What prayer was answered?" is 60 characters (`new-testimony.tsx`, and
 * `testimonyTitle` cuts a point's text to 60); "What happened" is `TEXT_LIMITS.testimony`
 * (5000, `lamb-app/src/lib/limits.ts`, the answered-prayer screen; the wall's own sheet stops
 * at 400). Messages never repeat the text.
 */
export const TESTIMONY_ANSWERED_MAX = 60;
export const TESTIMONY_TEXT_MAX = 5000;

const ANSWERED_MESSAGE = 'Please say which prayer was answered.';
const TEXT_MESSAGE = 'Please tell your circle what happened.';

/** An id made on the phone (the app's prayer point id). */
export const pointIdField = z
  .string('That prayer point id isn’t valid.')
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'That prayer point id isn’t valid.');

/**
 * POST /v1/circles/:id/testimonies: the app's `addTestimony(id, answered, text, pointId?)`.
 * Unknown keys are dropped.
 */
export const createTestimonySchema = z.object({
  answered: z
    .string(ANSWERED_MESSAGE)
    .trim()
    .min(1, ANSWERED_MESSAGE)
    .max(
      TESTIMONY_ANSWERED_MAX,
      `Please keep the answered prayer under ${TESTIMONY_ANSWERED_MAX} characters.`,
    ),
  text: z
    .string(TEXT_MESSAGE)
    .trim()
    .min(1, TEXT_MESSAGE)
    .max(
      TESTIMONY_TEXT_MAX,
      `Please keep your testimony under ${TESTIMONY_TEXT_MAX} characters.`,
    ),
  pointId: pointIdField.optional(),
});
export type CreateTestimonyInput = z.infer<typeof createTestimonySchema>;

// ─── Swagger shapes (documentation only) ──

export class CreateTestimonyBodyDto {
  @ApiProperty({
    example: 'Healing for Grandma',
    maxLength: TESTIMONY_ANSWERED_MAX,
  })
  answered!: string;
  @ApiProperty({
    example: 'Grandma came home today.',
    maxLength: TESTIMONY_TEXT_MAX,
  })
  text!: string;
  @ApiPropertyOptional({
    example: '1734250000000',
    description:
      'The prayer point it came from. The same pointId again updates your testimony instead of adding one.',
  })
  pointId?: string;
}

export class TestimonyDto {
  @ApiProperty({ example: '6f1c…' })
  id!: string;
  @ApiProperty({ description: 'The author’s user id' })
  memberId!: string;
  @ApiProperty({ example: '2026-12-15T07:30:00.000Z' })
  date!: string;
  @ApiProperty({ example: 'Healing for Grandma' })
  answered!: string;
  @ApiProperty({ example: 'Grandma came home today.' })
  text!: string;
  @ApiProperty({ example: 3 })
  amens!: number;
  @ApiProperty({ example: false })
  saidAmen!: boolean;
  @ApiPropertyOptional({ description: 'Only on your own testimonies' })
  pointId?: string;
}

export class TestimonyResponseDto {
  @ApiProperty({ type: TestimonyDto })
  data!: TestimonyDto;
}

class TestimonyPageDto {
  @ApiProperty({ type: [TestimonyDto] })
  items!: TestimonyDto[];
  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}

export class TestimonyPageResponseDto {
  @ApiProperty({ type: TestimonyPageDto })
  data!: TestimonyPageDto;
}
