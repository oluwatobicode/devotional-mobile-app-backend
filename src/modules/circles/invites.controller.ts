import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Idempotent } from '../../common/idempotency/idempotent.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import type { Circle, InvitePreview } from '../../types/circle.types';
import { CircleMembersService } from './circle-members.service';
import {
  acceptInviteSchema,
  AcceptInviteBodyDto,
  CircleResponseDto,
  InvitePreviewResponseDto,
  type AcceptInviteInput,
} from './dto/circle.dto';
import { InviteIpThrottleGuard } from './guards/invite-ip-throttle.guard';

/**
 * Per user (the global limiter counts signed-in requests per user), each route:
 * 10 an hour. InviteIpThrottleGuard adds 30 an hour per IP (docs/backend.md §15).
 */
export const INVITE_RATE_LIMITS = {
  lookup: { default: { limit: 10, ttl: 60 * 60_000 } },
  accept: { default: { limit: 10, ttl: 60 * 60_000 } },
} as const;

const CODE = {
  name: 'code',
  example: 'LAMBA-7Q2K',
  description: 'Any case; with or without "LAMBA-"',
} as const;

/** Invites (block 4.5): look a code up, join with it. Renewing a code is on /circles/:id/invite. */
@ApiTags('circles')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@ApiTooManyRequestsResponse({
  description: 'RATE_LIMITED (10 an hour per user, 30 an hour per IP)',
})
@Controller('invites')
export class InvitesController {
  constructor(private readonly members: CircleMembersService) {}

  @Get(':code')
  @Throttle(INVITE_RATE_LIMITS.lookup)
  @UseGuards(InviteIpThrottleGuard)
  @ApiOperation({
    summary:
      'What the join screens show for a code: name, type, member count, whether it’s full, the challenge, the owner’s name. Nothing private.',
  })
  @ApiParam(CODE)
  @ApiOkResponse({ type: InvitePreviewResponseDto })
  @ApiNotFoundResponse({
    description: 'INVITE_INVALID (unknown, expired or revoked)',
  })
  lookup(
    @CurrentUser() { userId }: AuthContext,
    @Param('code') code: string,
  ): Promise<InvitePreview> {
    return this.members.preview(userId, code);
  }

  @Post(':code/accept')
  @Idempotent()
  @Throttle(INVITE_RATE_LIMITS.accept)
  @UseGuards(InviteIpThrottleGuard)
  @ApiOperation({
    summary:
      'Join the circle as a doer or supporter. 201 with the circle; 200 with the circle if you’re already in it (nothing changes). Needs an Idempotency-Key.',
  })
  @ApiParam(CODE)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: AcceptInviteBodyDto })
  @ApiCreatedResponse({ type: CircleResponseDto })
  @ApiOkResponse({ type: CircleResponseDto, description: 'Already a member' })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED / IDEMPOTENCY_KEY_INVALID',
  })
  @ApiNotFoundResponse({
    description: 'INVITE_INVALID (unknown, expired or revoked)',
  })
  @ApiConflictResponse({
    description: 'CIRCLE_FULL / CIRCLE_LIMIT_REACHED / REQUEST_IN_PROGRESS',
  })
  async accept(
    @CurrentUser() { userId }: AuthContext,
    @Param('code') code: string,
    @Body(new ZodValidationPipe(acceptInviteSchema)) body: AcceptInviteInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Circle> {
    const result = await this.members.accept(userId, code, body.role);
    if (!result.joined) res.status(HttpStatus.OK);
    return result.circle;
  }
}
