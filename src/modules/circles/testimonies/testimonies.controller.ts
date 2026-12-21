import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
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
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Idempotent } from '../../../common/idempotency/idempotent.decorator';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type { Testimony, TestimonyPage } from '../../../types/circle.types';
import {
  CircleMemberGuard,
  CurrentMembership,
  type CircleMembership,
} from '../guards/circle-member.guard';
import {
  SHARED_PAGE_DEFAULT,
  SHARED_PAGE_MAX,
  sharedPageQuerySchema,
  type SharedPageQuery,
} from '../shared-text';
import { TestimoniesService } from './testimonies.service';
import {
  createTestimonySchema,
  CreateTestimonyBodyDto,
  TestimonyPageResponseDto,
  TestimonyResponseDto,
  type CreateTestimonyInput,
} from './testimony.dto';

// per-user limit; stops a script flooding a circle
export const SHARED_POST_RATE_LIMIT = {
  default: { limit: 30, ttl: 60 * 60_000 },
} as const;

// Amen and "I prayed for this": per user, each route its own count (keeps idempotency records few)
export const REACTION_RATE_LIMIT = {
  default: { limit: 60, ttl: 60 * 60_000 },
} as const;

const CIRCLE_ID = { name: 'id', format: 'uuid' } as const;
const TESTIMONY_ID = { name: 'testimonyId', format: 'uuid' } as const;

// The testimony wall (block 4.8). Members only; anyone else gets 404 CIRCLE_NOT_FOUND.
@ApiTags('circles')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / TESTIMONY_NOT_FOUND' })
@UseGuards(CircleMemberGuard)
@Controller('circles/:id/testimonies')
export class TestimoniesController {
  constructor(private readonly testimonies: TestimoniesService) {}

  @Get()
  @ApiOperation({
    summary:
      'The testimony wall, newest first, with Amen counts and whether you said Amen. Pass nextCursor back as cursor for older ones.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `1–${SHARED_PAGE_MAX}, default ${SHARED_PAGE_DEFAULT}`,
  })
  @ApiOkResponse({ type: TestimonyPageResponseDto })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  list(
    @CurrentMembership() m: CircleMembership,
    @Query(new ZodValidationPipe(sharedPageQuerySchema)) query: SharedPageQuery,
  ): Promise<TestimonyPage> {
    return this.testimonies.page(m.circleId, m.userId, query);
  }

  @Post()
  @Idempotent()
  @Throttle(SHARED_POST_RATE_LIMIT)
  @ApiOperation({
    summary:
      'Share a testimony (the app’s addTestimony). With a pointId you already shared: updates yours (200) instead of adding one (201). Tells the circle "God answered!" (no text). Needs an Idempotency-Key.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: CreateTestimonyBodyDto })
  @ApiCreatedResponse({ type: TestimonyResponseDto })
  @ApiOkResponse({ type: TestimonyResponseDto, description: 'Updated' })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED / IDEMPOTENCY_KEY_INVALID',
  })
  @ApiConflictResponse({ description: 'REQUEST_IN_PROGRESS' })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  async create(
    @CurrentMembership() m: CircleMembership,
    @Body(new ZodValidationPipe(createTestimonySchema))
    body: CreateTestimonyInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Testimony> {
    const { testimony, created } = await this.testimonies.create(m, body);
    if (!created) res.status(HttpStatus.OK);
    return testimony;
  }

  @Delete(':testimonyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Remove a testimony: its author, or the circle’s owner or an admin.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(TESTIMONY_ID)
  @ApiNoContentResponse()
  @ApiForbiddenResponse({ description: 'REMOVE_NOT_ALLOWED' })
  async remove(
    @CurrentMembership() m: CircleMembership,
    @Param('testimonyId') testimonyId: string,
  ): Promise<void> {
    await this.testimonies.remove(m, testimonyId);
  }

  @Post(':testimonyId/amen')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @Throttle(REACTION_RATE_LIMIT)
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED (60 an hour)' })
  @ApiOperation({
    summary:
      'Say Amen, once per member (again changes nothing). Returns the testimony. Needs an Idempotency-Key.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(TESTIMONY_ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ type: TestimonyResponseDto })
  @ApiBadRequestResponse({ description: 'IDEMPOTENCY_KEY_INVALID' })
  amen(
    @CurrentMembership() m: CircleMembership,
    @Param('testimonyId') testimonyId: string,
  ): Promise<Testimony> {
    return this.testimonies.amen(m, testimonyId, true);
  }

  @Delete(':testimonyId/amen')
  @ApiOperation({
    summary:
      'Take your Amen back (the app’s toggleAmen). Without one, changes nothing. Returns the testimony.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(TESTIMONY_ID)
  @ApiOkResponse({ type: TestimonyResponseDto })
  unAmen(
    @CurrentMembership() m: CircleMembership,
    @Param('testimonyId') testimonyId: string,
  ): Promise<Testimony> {
    return this.testimonies.amen(m, testimonyId, false);
  }
}
