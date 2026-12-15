import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Idempotent } from '../../../common/idempotency/idempotent.decorator';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type { Circle } from '../../../types/circle.types';
import { CirclesService } from '../circles.service';
import { CircleResponseDto } from '../dto/circle.dto';
import {
  CircleMemberGuard,
  CurrentMembership,
  type CircleMembership,
} from '../guards/circle-member.guard';
import {
  gapSchema,
  GapBodyDto,
  nudgeSchema,
  NudgeBodyDto,
  type GapInput,
  type NudgeInput,
} from './help.dto';
import { CircleHelpService } from './help.service';

/**
 * Per user. A nudge is once a day per person and circle (at most 11 a circle a day), a cover
 * at most `standInGapPerWeek` a week; these only stop a script hammering the routes.
 */
export const HELP_RATE_LIMITS = {
  nudge: { default: { limit: 30, ttl: 60 * 60_000 } },
  gap: { default: { limit: 10, ttl: 60 * 60_000 } },
} as const;

const CIRCLE_ID = { name: 'id', format: 'uuid' } as const;

/** Nudges and stand in the gap (block 4.7). Members only; anyone else gets 404 CIRCLE_NOT_FOUND. */
@ApiTags('circles')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@UseGuards(CircleMemberGuard)
@Controller('circles/:id')
export class CircleHelpController {
  constructor(
    private readonly help: CircleHelpService,
    private readonly circles: CirclesService,
  ) {}

  @Post('nudges')
  @Idempotent()
  @Throttle(HELP_RATE_LIMITS.nudge)
  @ApiOperation({
    summary:
      'Nudge a member who isn’t done today (the app’s nudge). Once a day per person, on your calendar. Returns the circle (nudgedToday includes them). Needs an Idempotency-Key.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: NudgeBodyDto })
  @ApiCreatedResponse({ type: CircleResponseDto })
  @ApiBadRequestResponse({
    description:
      'VALIDATION_FAILED / IDEMPOTENCY_KEY_INVALID / NOT_FOR_YOURSELF',
  })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND' })
  @ApiConflictResponse({
    description:
      'NUDGE_ALREADY_SENT / MEMBER_NOT_DOER / MEMBER_ALREADY_DONE / MEMBER_ALREADY_COVERED / REQUEST_IN_PROGRESS',
  })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  async nudge(
    @CurrentMembership() m: CircleMembership,
    @Body(new ZodValidationPipe(nudgeSchema)) body: NudgeInput,
  ): Promise<Circle> {
    await this.help.nudge(m, body);
    return this.circles.get(m.circleId, m.userId);
  }

  @Post('gaps')
  @Idempotent()
  @Throttle(HELP_RATE_LIMITS.gap)
  @ApiOperation({
    summary:
      'Stand in the gap for a member with your finished prayer session from today (push the session first). Returns the circle (the member shows done, "Covered by …"). Needs an Idempotency-Key.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: GapBodyDto })
  @ApiCreatedResponse({ type: CircleResponseDto })
  @ApiBadRequestResponse({
    description:
      'VALIDATION_FAILED / IDEMPOTENCY_KEY_INVALID / NOT_FOR_YOURSELF',
  })
  @ApiNotFoundResponse({
    description: 'CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND / SESSION_NOT_FOUND',
  })
  @ApiConflictResponse({
    description:
      'SESSION_NOT_FINISHED / SESSION_NOT_TODAY / SESSION_ALREADY_USED / GAP_LIMIT_REACHED / MEMBER_NOT_DOER / MEMBER_ALREADY_DONE / MEMBER_ALREADY_COVERED / REQUEST_IN_PROGRESS',
  })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  async gap(
    @CurrentMembership() m: CircleMembership,
    @Body(new ZodValidationPipe(gapSchema)) body: GapInput,
  ): Promise<Circle> {
    await this.help.cover(m, body);
    return this.circles.get(m.circleId, m.userId);
  }
}
