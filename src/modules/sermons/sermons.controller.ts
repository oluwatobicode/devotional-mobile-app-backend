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
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { todayQuerySchema, type TodayQuery } from './dto/today-query.dto';
import type { Sermon, SermonList } from '../../types/sermon.types';
import {
  SermonListResponseDto,
  SermonResponseDto,
} from './dto/sermon-response.dto';
import { SermonsService } from './sermons.service';

const CACHE_CONTROL = 'public, max-age=300';

/**
 * Public reads are not rate limited: many phones share one IP (church Wi-Fi,
 * carrier NAT), and both answers are cacheable. Caching headers are set only
 * once the response is known to succeed, so an error is never cached.
 */
@ApiTags('sermons')
@Controller('sermons')
export class SermonsController {
  constructor(private readonly sermons: SermonsService) {}

  @Get()
  @Public()
  @SkipThrottle()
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
    const etag = await this.sermons.etag();
    if (etagMatches(ifNoneMatch, etag)) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', CACHE_CONTROL);
      res.status(304);
      return undefined;
    }
    const list = await this.sermons.list();
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', CACHE_CONTROL);
    return list;
  }

  @Get('today')
  @Public()
  @SkipThrottle()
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

/** If-None-Match uses weak comparison: `W/"x"` matches `"x"`; `*` matches anything. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (tag: string) => tag.trim().replace(/^W\//, '');
  return header
    .split(',')
    .some((tag) => tag.trim() === '*' || strip(tag) === strip(etag));
}
