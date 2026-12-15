import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Idempotent } from '../../common/idempotency/idempotent.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import type { Circle, CircleNotify } from '../../types/circle.types';
import { CircleMembersService } from './circle-members.service';
import { CirclesService } from './circles.service';
import {
  circleNotifySchema,
  CircleNotifyBodyDto,
  CircleNotifyResponseDto,
  CircleListResponseDto,
  CircleResponseDto,
  createCircleSchema,
  CreateCircleBodyDto,
  updateCircleSchema,
  UpdateCircleBodyDto,
  updateMemberSchema,
  UpdateMemberBodyDto,
  type CircleNotifyInput,
  type CreateCircleInput,
  type UpdateCircleInput,
  type UpdateMemberInput,
} from './dto/circle.dto';
import {
  CircleMemberGuard,
  CurrentMembership,
  type CircleMembership,
} from './guards/circle-member.guard';
import {
  CircleAdminsAllowed,
  CircleOwnerGuard,
} from './guards/circle-owner.guard';

/**
 * Per user. Starting a circle is rare (a handful ever); 10 an hour leaves
 * room for retries and mistakes but stops a script. MAX_CIRCLES_PER_USER
 * caps the total.
 */
export const CIRCLE_RATE_LIMITS = {
  create: { default: { limit: 10, ttl: 60 * 60_000 } },
} as const;

const CIRCLE_ID = { name: 'id', format: 'uuid' } as const;
const MEMBER_ID = {
  name: 'memberId',
  description: 'The member’s user id, or "me"',
} as const;

/** Circles (block 4.4) and their members (4.5). Joining is on /invites; boards 4.6; nudges 4.7; testimonies and requests 4.8. */
@ApiTags('circles')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@Controller('circles')
export class CirclesController {
  constructor(
    private readonly circles: CirclesService,
    private readonly members: CircleMembersService,
  ) {}

  @Post()
  @Idempotent()
  @Throttle(CIRCLE_RATE_LIMITS.create)
  @ApiOperation({
    summary:
      'Start a circle (the app’s NewCircle). The caller is its owner, a doer. 12 members, or 2 for a partner circle. Needs an Idempotency-Key.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: CreateCircleBodyDto })
  @ApiCreatedResponse({ type: CircleResponseDto })
  @ApiBadRequestResponse({
    description:
      'VALIDATION_FAILED / UNKNOWN_CHALLENGE / IDEMPOTENCY_KEY_INVALID',
  })
  @ApiConflictResponse({
    description: 'CIRCLE_LIMIT_REACHED / REQUEST_IN_PROGRESS',
  })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  create(
    @CurrentUser() { userId }: AuthContext,
    @Body(new ZodValidationPipe(createCircleSchema)) body: CreateCircleInput,
  ): Promise<Circle> {
    return this.circles.create(userId, body);
  }

  @Get()
  @ApiOperation({ summary: 'The circles I’m in, oldest first' })
  @ApiOkResponse({ type: CircleListResponseDto })
  list(@CurrentUser() { userId }: AuthContext): Promise<Circle[]> {
    return this.circles.list(userId);
  }

  @Get(':id')
  @UseGuards(CircleMemberGuard)
  @ApiOperation({
    summary: 'One circle. Members only; anyone else gets 404.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiOkResponse({ type: CircleResponseDto })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND' })
  get(@CurrentMembership() m: CircleMembership): Promise<Circle> {
    return this.circles.get(m.circleId, m.userId);
  }

  @Patch(':id')
  @UseGuards(CircleOwnerGuard)
  @CircleAdminsAllowed()
  @ApiOperation({
    summary:
      'Rename and / or change the challenge. Owner or admins. Returns the circle.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiBody({ type: UpdateCircleBodyDto })
  @ApiOkResponse({ type: CircleResponseDto })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED / UNKNOWN_CHALLENGE',
  })
  @ApiForbiddenResponse({ description: 'CIRCLE_ADMIN_ONLY' })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND' })
  update(
    @CurrentMembership() m: CircleMembership,
    @Body(new ZodValidationPipe(updateCircleSchema)) body: UpdateCircleInput,
  ): Promise<Circle> {
    return this.circles.update(m, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CircleOwnerGuard)
  @ApiOperation({
    summary:
      'Delete the circle and everything in it, for everyone. Owner only.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiNoContentResponse()
  @ApiForbiddenResponse({ description: 'CIRCLE_OWNER_ONLY' })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND' })
  async remove(@CurrentMembership() m: CircleMembership): Promise<void> {
    await this.circles.remove(m);
  }

  @Patch(':id/me/notifications')
  @UseGuards(CircleMemberGuard)
  @ApiOperation({
    summary:
      'My own switches for this circle (the app’s notify). Send only the ones that change; returns all three.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiBody({ type: CircleNotifyBodyDto })
  @ApiOkResponse({ type: CircleNotifyResponseDto })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND' })
  setNotify(
    @CurrentMembership() m: CircleMembership,
    @Body(new ZodValidationPipe(circleNotifySchema)) body: CircleNotifyInput,
  ): Promise<CircleNotify> {
    return this.circles.setNotify(m, body);
  }

  @Post(':id/invite')
  @UseGuards(CircleOwnerGuard)
  @CircleAdminsAllowed()
  @ApiOperation({
    summary:
      'A new invite code for 7 days; the old one stops working at once. Owner or admins. Returns the circle.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiCreatedResponse({ type: CircleResponseDto })
  @ApiForbiddenResponse({ description: 'CIRCLE_ADMIN_ONLY' })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND' })
  renewInvite(@CurrentMembership() m: CircleMembership): Promise<Circle> {
    return this.members.renewInvite(m);
  }

  @Patch(':id/members/:memberId')
  @UseGuards(CircleMemberGuard)
  @ApiOperation({
    summary:
      'Change a member’s role (yours, or anyone’s as owner / admin) or badge (owner only; never the owner’s). Returns the circle.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(MEMBER_ID)
  @ApiBody({ type: UpdateMemberBodyDto })
  @ApiOkResponse({ type: CircleResponseDto })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  @ApiForbiddenResponse({
    description:
      'CIRCLE_ADMIN_ONLY / CIRCLE_OWNER_ONLY / CIRCLE_OWNER_PROTECTED',
  })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND' })
  updateMember(
    @CurrentMembership() m: CircleMembership,
    @Param('memberId') memberId: string,
    @Body(new ZodValidationPipe(updateMemberSchema)) body: UpdateMemberInput,
  ): Promise<Circle> {
    return this.members.updateMember(m, memberId, body);
  }

  @Delete(':id/members/:memberId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CircleMemberGuard)
  @ApiOperation({
    summary:
      'Yourself ("me" or your id): leave (the owner’s place passes to the oldest admin, then the oldest member; the last one out deletes the circle). Anyone else: remove them (owner or admins; only the owner removes an admin; never the owner).',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(MEMBER_ID)
  @ApiNoContentResponse()
  @ApiForbiddenResponse({
    description:
      'CIRCLE_ADMIN_ONLY / CIRCLE_OWNER_ONLY / CIRCLE_OWNER_PROTECTED',
  })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND' })
  async removeMember(
    @CurrentMembership() m: CircleMembership,
    @Param('memberId') memberId: string,
  ): Promise<void> {
    await this.members.removeMember(m, memberId);
  }
}
