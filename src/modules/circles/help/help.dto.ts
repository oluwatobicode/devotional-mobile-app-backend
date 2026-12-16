import { ApiProperty } from '@nestjs/swagger';
import { z } from 'zod';

const MEMBER_MESSAGE = 'Please choose someone in the circle.';

// member's user id, or "me" which is always refused
const memberIdField = z
  .string(MEMBER_MESSAGE)
  .regex(/^[A-Za-z0-9_-]{1,64}$/, MEMBER_MESSAGE);

// POST /v1/circles/:id/nudges: the app's `nudge(id, memberId)`. Unknown keys are dropped.
export const nudgeSchema = z.object({ memberId: memberIdField });
export type NudgeInput = z.infer<typeof nudgeSchema>;

// stand in the gap: sent after the prayer session is finished and pushed
export const gapSchema = z.object({
  memberId: memberIdField,
  sessionId: z
    .string('Please finish a prayer time first.')
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'That prayer time id isn’t valid.'),
});
export type GapInput = z.infer<typeof gapSchema>;

// ─── Swagger shapes (documentation only) ──

export class NudgeBodyDto {
  @ApiProperty({ description: 'The member’s user id', format: 'uuid' })
  memberId!: string;
}

export class GapBodyDto {
  @ApiProperty({ description: 'The member’s user id', format: 'uuid' })
  memberId!: string;

  @ApiProperty({
    example: '1734250000000',
    description:
      'Your finished prayer session from today (its sync id), already pushed',
  })
  sessionId!: string;
}
