import { Controller, Get, Headers, Query, Res } from '@nestjs/common';
import {
  ApiHeader,
  ApiNotFoundResponse,
  ApiNotModifiedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { etagMatches } from '../../common/utils/etag';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { todayQuerySchema, type TodayQuery } from './dto/today-query.dto';
import type { Sermon, SermonList } from '../../types/sermon.types';
import {
  SermonListResponseDto,
  SermonResponseDto,
} from './dto/sermon-response.dto';
import { SermonsService } from './sermons.service';

const CACHE_CONTROL = 'public, max-age=300';

// per ip (an ipv6 /64 counts once): generous, church wi-fi shares one address
export const SERMON_RATE_LIMIT = {
  default: { limit: 600, ttl: 60_000 },
} as const;

// public reads, limited per ip; the list comes from a 60 s in-process cache; errors never cached
@ApiTags('sermons')
@Controller('sermons')
export class SermonsController {
  constructor(private readonly sermons: SermonsService) {}

  @Get()
  @Public()
  @Throttle(SERMON_RATE_LIMIT)
  @ApiOperation({
    summary:
      'The sermon list, newest first (same shape as the app’s sermons.json). ' +
      'Send the ETag back in If-None-Match to get 304 when nothing changed.',
  })
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiOkResponse({ type: SermonListResponseDto })
  @ApiNotModifiedResponse({ description: 'The list has not changed' })
  async list(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SermonList | undefined> {
    const { etag, list } = await this.sermons.cachedList();
    if (etagMatches(ifNoneMatch, etag)) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', CACHE_CONTROL);
      res.status(304);
      return undefined;
    }
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', CACHE_CONTROL);
    return list;
  }

  @Get('today')
  @Public()
  @Throttle(SERMON_RATE_LIMIT)
  @ApiOperation({
    summary:
      'Today’s sermon: the one staff picked (AppSetting today_sermon), else one a day cycling through the list (same rule as the app).',
  })
  @ApiQuery({
    name: 'date',
    required: false,
    description:
      'The phone’s local day, YYYY-MM-DD. Defaults to today in Lagos.',
  })
  @ApiOkResponse({ type: SermonResponseDto })
  @ApiNotFoundResponse({ description: 'SERMON_NOT_FOUND: no sermons yet' })
  async today(
    @Query(new ZodValidationPipe(todayQuerySchema)) query: TodayQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Sermon> {
    const sermon = await this.sermons.today(query.date);
    res.setHeader('Cache-Control', CACHE_CONTROL);
    return sermon;
  }
}

// Kept here too for existing imports; lives in common/utils/etag.ts.
export { etagMatches };
