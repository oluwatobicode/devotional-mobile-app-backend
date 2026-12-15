import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import { CHALLENGE_KIND } from '../../../types/challenge.types';

/**
 * One challenge in prisma/data/challenges.json (the `challenges` of the app's
 * src/data/circles.json, as is). Strict: a misspelt field fails the seed instead of being dropped.
 */
export const challengeSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,64}$/),
    title: z.string().min(1),
    kind: z.enum([CHALLENGE_KIND.PRAYER, CHALLENGE_KIND.READING]),
    days: z.number().int().min(1).max(366),
    rule: z.string().min(1),
    minutes: z.number().int().min(1).optional(),
    icon: z.string().min(1),
    color: z.string().min(1),
  })
  .strict();

export const challengeFileSchema = z
  .array(challengeSchema)
  .refine((list) => new Set(list.map((c) => c.id)).size === list.length, {
    message: 'Two challenges share an id',
  });

/** Swagger shapes for GET /v1/challenges (documentation only; the type is src/types/challenge.types.ts). */
export class ChallengeDto {
  @ApiProperty({ example: 'prayer-21' })
  id!: string;

  @ApiProperty({ example: '21 Days of Prayer' })
  title!: string;

  @ApiProperty({ enum: Object.values(CHALLENGE_KIND), example: 'prayer' })
  kind!: string;

  @ApiProperty({ example: 21 })
  days!: number;

  @ApiProperty({
    example: 'Pray {minutes} min daily',
    description: 'The app fills in {minutes}',
  })
  rule!: string;

  @ApiPropertyOptional({ example: 30 })
  minutes?: number;

  @ApiProperty({ example: 'hand-heart' })
  icon!: string;

  @ApiProperty({ example: 'prayer' })
  color!: string;
}

export class ChallengeListResponseDto {
  @ApiProperty({ type: [ChallengeDto], description: 'In the app’s order' })
  data!: ChallengeDto[];
}
