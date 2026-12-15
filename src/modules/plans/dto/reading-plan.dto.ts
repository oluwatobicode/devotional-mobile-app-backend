import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';

/**
 * One plan in prisma/data/reading-plans.json (the app's src/data/reading-plans.json, as is).
 * Strict: a misspelt field fails the seed instead of being dropped.
 */
const planDaySchema = z
  .object({
    book: z.string().regex(/^[1-3A-Z][A-Z0-9]{2}$/),
    from: z.number().int().min(1),
    to: z.number().int().min(1).optional(),
    title: z.string().min(1),
  })
  .strict()
  .refine((day) => day.to === undefined || day.to >= day.from, {
    message: '`to` comes before `from`',
  });

export const readingPlanSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,64}$/),
    title: z.string().min(1),
    icon: z.string().min(1),
    color: z.string().min(1),
    darkText: z.boolean().optional(),
    tone: z.string().min(1),
    summary: z.string(),
    description: z.string(),
    minutes: z.number().int().min(0),
    readers: z.number().int().min(0).optional(),
    meta: z.string().optional(),
    tag: z.string().optional(),
    challenge: z.string().optional(),
    days: z.array(planDaySchema).min(1).max(366),
  })
  .strict();

export const readingPlanFileSchema = z
  .array(readingPlanSchema)
  .refine((plans) => new Set(plans.map((p) => p.id)).size === plans.length, {
    message: 'Two plans share an id',
  });

/** Swagger shapes for GET /v1/plans (documentation only; the type is src/types/plan.types.ts). */
export class PlanDayDto {
  @ApiProperty({ example: 'MAT', description: 'USFM book code' })
  book!: string;

  @ApiProperty({ example: 1 })
  from!: number;

  @ApiPropertyOptional({
    example: 3,
    description: 'Last chapter; absent for one chapter',
  })
  to?: number;

  @ApiProperty({ example: 'The birth and baptism of Jesus' })
  title!: string;
}

export class ReadingPlanDto {
  @ApiProperty({ example: 'gospels-30' })
  id!: string;

  @ApiProperty({ example: 'Gospels in 30 days' })
  title!: string;

  @ApiProperty({ example: 'book' })
  icon!: string;

  @ApiProperty({ example: 'track-bible' })
  color!: string;

  @ApiPropertyOptional({ example: true })
  darkText?: boolean;

  @ApiProperty({ example: 'blue' })
  tone!: string;

  @ApiProperty({ example: 'Matthew to John, about 10 minutes a day.' })
  summary!: string;

  @ApiProperty({
    example:
      'Walk with Jesus through all four Gospels, about three chapters a day.',
  })
  description!: string;

  @ApiProperty({ example: 10 })
  minutes!: number;

  @ApiPropertyOptional({ example: 1940 })
  readers?: number;

  @ApiPropertyOptional()
  meta?: string;

  @ApiPropertyOptional({ example: 'Start here' })
  tag?: string;

  @ApiPropertyOptional({ example: 'gospels-30' })
  challenge?: string;

  @ApiProperty({ type: [PlanDayDto] })
  days!: PlanDayDto[];
}

export class ReadingPlanListResponseDto {
  @ApiProperty({ type: [ReadingPlanDto], description: 'In the app’s order' })
  data!: ReadingPlanDto[];
}
