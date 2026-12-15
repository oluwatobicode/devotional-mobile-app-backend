import { Controller, Get, Headers, Res } from '@nestjs/common';
import {
  ApiHeader,
  ApiNotModifiedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { contentEtag, etagMatches } from '../../common/utils/etag';
import type { ChallengeTemplate } from '../../types/challenge.types';
import { ChallengeListResponseDto } from './dto/challenge.dto';
import { ChallengesService } from './challenges.service';

const CACHE_CONTROL = 'public, max-age=300';

/**
 * The challenge templates circles pick from (block 4.1). Public and not rate limited, like
 * /sermons. The ETag is a hash of the body, so any edit changes it.
 */
@ApiTags('challenges')
@Controller('challenges')
export class ChallengesController {
  constructor(private readonly challenges: ChallengesService) {}

  @Get()
  @Public()
  @SkipThrottle()
  @ApiOperation({
    summary:
      'The challenges, in the app’s order (same shape as `challenges` in the app’s circles.json). ' +
      'Send the ETag back in If-None-Match to get 304 when nothing changed.',
  })
  @ApiHeader({ name: 'If-None-Match', required: false })
  @ApiOkResponse({ type: ChallengeListResponseDto })
  @ApiNotModifiedResponse({ description: 'The list has not changed' })
  async list(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ChallengeTemplate[] | undefined> {
    const challenges = await this.challenges.list();
    const etag = contentEtag(challenges);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', CACHE_CONTROL);
    if (etagMatches(ifNoneMatch, etag)) {
      res.status(304);
      return undefined;
    }
    return challenges;
  }
}
