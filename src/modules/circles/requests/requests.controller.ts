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
import { Idempotent } from '../../../common/idempotency/idempotent.decorator';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type {
  CircleRequest,
  CircleRequestPage,
} from '../../../types/circle.types';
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
import {
  REACTION_RATE_LIMIT,
  SHARED_POST_RATE_LIMIT,
} from '../testimonies/testimonies.controller';
import {
  createRequestSchema,
  CreateRequestBodyDto,
  CircleRequestPageResponseDto,
  CircleRequestResponseDto,
  type CreateRequestInput,
} from './request.dto';
import { RequestsService } from './requests.service';

const CIRCLE_ID = { name: 'id', format: 'uuid' } as const;
const REQUEST_ID = { name: 'requestId', format: 'uuid' } as const;

// Circle prayer requests (block 4.8). Members only; anyone else gets 404 CIRCLE_NOT_FOUND.
@ApiTags('circles')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / REQUEST_NOT_FOUND' })
@UseGuards(CircleMemberGuard)
@Controller('circles/:id/requests')
export class RequestsController {
  constructor(private readonly requests: RequestsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Prayer requests, newest first, with prayedCount and the last day you prayed (prayedByMe). Pass nextCursor back as cursor for older ones.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `1–${SHARED_PAGE_MAX}, default ${SHARED_PAGE_DEFAULT}`,
  })
  @ApiOkResponse({ type: CircleRequestPageResponseDto })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  list(
    @CurrentMembership() m: CircleMembership,
    @Query(new ZodValidationPipe(sharedPageQuerySchema)) query: SharedPageQuery,
  ): Promise<CircleRequestPage> {
    return this.requests.page(m.circleId, m.userId, query);
  }

  @Post()
  @Idempotent()
  @Throttle(SHARED_POST_RATE_LIMIT)
  @ApiOperation({
    summary:
      'Ask the circle for prayer (the app’s askForPrayer, up to 200 characters). Tells everyone else (no text). Needs an Idempotency-Key.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: CreateRequestBodyDto })
  @ApiCreatedResponse({ type: CircleRequestResponseDto })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED / IDEMPOTENCY_KEY_INVALID',
  })
  @ApiConflictResponse({ description: 'REQUEST_IN_PROGRESS' })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  create(
    @CurrentMembership() m: CircleMembership,
    @Body(new ZodValidationPipe(createRequestSchema)) body: CreateRequestInput,
  ): Promise<CircleRequest> {
    return this.requests.create(m, body);
  }

  @Post(':requestId/answer')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark your own request answered (again changes nothing). Returns the request.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(REQUEST_ID)
  @ApiOkResponse({ type: CircleRequestResponseDto })
  @ApiForbiddenResponse({ description: 'REQUEST_AUTHOR_ONLY' })
  answer(
    @CurrentMembership() m: CircleMembership,
    @Param('requestId') requestId: string,
  ): Promise<CircleRequest> {
    return this.requests.answer(m, requestId);
  }

  @Post(':requestId/prayers')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @Throttle(REACTION_RATE_LIMIT)
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED (60 an hour)' })
  @ApiOperation({
    summary:
      '"I prayed for this": once a day per member, on your own calendar (again the same day changes nothing). Never ticks Prayer. Returns the request. Needs an Idempotency-Key.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(REQUEST_ID)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOkResponse({ type: CircleRequestResponseDto })
  @ApiBadRequestResponse({ description: 'IDEMPOTENCY_KEY_INVALID' })
  pray(
    @CurrentMembership() m: CircleMembership,
    @Param('requestId') requestId: string,
  ): Promise<CircleRequest> {
    return this.requests.pray(m, requestId);
  }

  @Delete(':requestId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Remove a request: the person who asked, or the circle’s owner or an admin.',
  })
  @ApiParam(CIRCLE_ID)
  @ApiParam(REQUEST_ID)
  @ApiNoContentResponse()
  @ApiForbiddenResponse({ description: 'REMOVE_NOT_ALLOWED' })
  async remove(
    @CurrentMembership() m: CircleMembership,
    @Param('requestId') requestId: string,
  ): Promise<void> {
    await this.requests.remove(m, requestId);
  }
}
