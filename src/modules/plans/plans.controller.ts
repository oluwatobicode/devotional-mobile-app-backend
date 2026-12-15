import { Controller, Get, Headers, Res } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiNotModifiedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import type { AuthContext } from '../../common/types/request.types';
import { contentEtag, etagMatches } from '../../common/utils/etag';
import type { ReadingPlan } from '../../types/plan.types';
import { ReadingPlanListResponseDto } from './dto/reading-plan.dto';
import { PlansService } from './plans.service';

const CACHE_CONTROL = 'public, max-age=300';
/** `/plans/mine` is the caller's own: no shared caches, always checked (ETag still works). */
const MINE_CACHE_CONTROL = 'private, no-cache';

/**
 * The reading plans (block 4.1a): the backend owns them, the app caches this list and keeps
 * its bundled file only as the first-launch fallback. Public and not rate limited, like
 * /sermons. The ETag is a hash of the body, so any edit (or hiding a plan) changes it.
 */
@ApiTags('plans')
@Controller('plans')
export class PlansController {
  constructor(private readonly plans: PlansService) {}

  @Get()
  @Public()
  @SkipThrottle()
  @ApiOperation({
    summary:
      'The reading plans, in the app’s order (same shape as the app’s reading-plans.json). ' +
      'Send the ETag back in If-None-Match to get 304 when nothing changed.',
  })
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiOkResponse({ type: ReadingPlanListResponseDto })
  @ApiNotModifiedResponse({ description: 'The list has not changed' })
  async list(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReadingPlan[] | undefined> {
    return withEtag(await this.plans.list(), ifNoneMatch, res, CACHE_CONTROL);
  }

  @Get('mine')
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'The plans the caller is on (progress not left), hidden ones included, same shape and ' +
      'order as GET /plans. A new phone uses it for plans staff hid after the user started them.',
  })
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiOkResponse({ type: ReadingPlanListResponseDto })
  @ApiNotModifiedResponse({ description: 'The list has not changed' })
  async mine(
    @CurrentUser() { userId }: AuthContext,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReadingPlan[] | undefined> {
    return withEtag(
      await this.plans.mine(userId),
      ifNoneMatch,
      res,
      MINE_CACHE_CONTROL,
    );
  }
}

/** Sets `ETag` and `Cache-Control`; a matching `If-None-Match` gets 304 and no body. */
function withEtag(
  plans: ReadingPlan[],
  ifNoneMatch: string | undefined,
  res: Response,
  cacheControl: string,
): ReadingPlan[] | undefined {
  const etag = contentEtag(plans);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', cacheControl);
  if (etagMatches(ifNoneMatch, etag)) {
    res.status(304);
    return undefined;
  }
  return plans;
}
