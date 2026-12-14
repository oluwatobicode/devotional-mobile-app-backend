import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import {
  PullResponseDto,
  PushBodyDto,
  PushResponseDto,
} from './dto/sync-docs.dto';
import {
  type PullQuery,
  type PushBody,
  SYNC_IMPORT_HEADER,
  pullQuerySchema,
  pushBodySchema,
  syncImportHeaderSchema,
} from './dto/sync.dto';
import { SyncService } from './sync.service';
import type { PullResult, PushResult } from '../../types/sync.types';

/**
 * Per-user limits. A phone pushes after changes and pulls on start-up, on foreground and
 * after each push, paging 1,000 rows at a time; the first sign-in upload (3.5) sends
 * several pushes of 500 in a row. These leave room for that and stop a runaway loop.
 */
export const SYNC_RATE_LIMITS = {
  push: { default: { limit: 60, ttl: 60_000 } },
  pull: { default: { limit: 120, ttl: 60_000 } },
} as const;

@ApiTags('sync')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
@Controller('sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Post('push')
  @HttpCode(HttpStatus.OK)
  @Throttle(SYNC_RATE_LIMITS.push)
  @ApiOperation({
    summary:
      'Send changes made on the phone (at most 500). Each is applied or refused on its own; a refusal never fails the others. Sending the same changes again changes nothing.',
  })
  @ApiHeader({
    name: 'X-Sync-Import',
    required: false,
    description:
      '`initial` on the first sign-in upload of the phone’s history: no 3-day limit back (days from 2020 to today + 1), and Prayer ticks need no session. Once per user: allowed for 1 hour after the first such push, then 409 IMPORT_ALREADY_DONE.',
  })
  @ApiBody({ type: PushBodyDto })
  @ApiOkResponse({ type: PushResponseDto })
  @ApiBadRequestResponse({
    description:
      'VALIDATION_FAILED: `changes` is missing, not a list, or has more than 500 items; or X-Sync-Import is not `initial`',
  })
  @ApiConflictResponse({
    description:
      'IMPORT_ALREADY_DONE: an X-Sync-Import push more than 1 hour after this user’s first one. Nothing in it was applied; send it again without the header.',
  })
  @ApiPayloadTooLargeResponse({
    description: 'PAYLOAD_TOO_LARGE: the body is over 2 MB',
  })
  push(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(pushBodySchema)) body: PushBody,
    @Headers(SYNC_IMPORT_HEADER) importHeader: string | undefined,
  ): Promise<PushResult> {
    // Nest doesn't run pipes on @Headers, so the header is checked here.
    const importing = new ZodValidationPipe(syncImportHeaderSchema).transform(
      importHeader,
    );
    return this.sync.push(auth.userId, body, { importing });
  }

  @Get('pull')
  @Throttle(SYNC_RATE_LIMITS.pull)
  @ApiOperation({
    summary:
      'This user’s rows changed after `since`, in rev order, including deletions (op "delete"). Pull again with since = rev while hasMore. `resync: true` (no changes): deletes this phone never pulled were purged; pull everything again from since=0, sending full=1 on the later pages.',
  })
  @ApiQuery({ name: 'since', required: false, example: '18200' })
  @ApiQuery({ name: 'limit', required: false, example: 1000 })
  @ApiQuery({
    name: 'full',
    required: false,
    example: '1',
    description:
      'On the pages after the first of a pull that started at since=0: never answered with resync.',
  })
  @ApiOkResponse({ type: PullResponseDto })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED: bad since, limit or full',
  })
  pull(
    @CurrentUser() auth: AuthContext,
    @Query(new ZodValidationPipe(pullQuerySchema)) query: PullQuery,
  ): Promise<PullResult> {
    return this.sync.pull(auth.userId, query);
  }
}
