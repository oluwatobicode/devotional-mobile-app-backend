import { Controller, Get, Param, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { BibleChapter, BibleTranslation } from '../../types/bible.types';
import { BibleService } from './bible.service';
import {
  BibleChapterResponseDto,
  BibleTranslationListResponseDto,
} from './dto/bible-response.dto';
import {
  chapterParamsSchema,
  type ChapterParams,
} from './dto/chapter-params.dto';

// phones may keep an answer at most this long, and never past youversion's limit
const MAX_PHONE_CACHE_SECONDS = 24 * 3600;

// youversion translations: signed-in users only, default rate limit
@ApiTags('bible')
@ApiBearerAuth()
@Controller('bible')
export class BibleController {
  constructor(private readonly bible: BibleService) {}

  @Get('translations')
  @ApiOperation({
    summary:
      'English translations from YouVersion that we can show, with the copyright text to show next to them. KJV stays bundled in the app.',
  })
  @ApiOkResponse({ type: BibleTranslationListResponseDto })
  @ApiServiceUnavailableResponse({
    description: 'BIBLE_UNAVAILABLE: YouVersion is down or not set up',
  })
  async translations(
    @Res({ passthrough: true }) res: Response,
  ): Promise<BibleTranslation[]> {
    const { value, ttlSeconds } = await this.bible.translations();
    setCacheControl(res, ttlSeconds);
    return value;
  }

  @Get(':translation/:book/:chapter')
  @ApiOperation({
    summary:
      'One chapter as plain verses, with the copyright text the app must show under it.',
  })
  @ApiParam({
    name: 'translation',
    example: '3034',
    description: 'id from /bible/translations',
  })
  @ApiParam({ name: 'book', example: 'JHN', description: 'USFM book code' })
  @ApiParam({ name: 'chapter', example: '3' })
  @ApiOkResponse({ type: BibleChapterResponseDto })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED: bad id, book or chapter',
  })
  @ApiNotFoundResponse({
    description:
      'TRANSLATION_NOT_FOUND: not offered or not licensed; CHAPTER_NOT_FOUND: not in this translation',
  })
  @ApiServiceUnavailableResponse({
    description: 'BIBLE_UNAVAILABLE: YouVersion is down or not set up',
  })
  async chapter(
    @Param(new ZodValidationPipe(chapterParamsSchema)) params: ChapterParams,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BibleChapter> {
    const { value, ttlSeconds } = await this.bible.chapter(
      params.translation,
      params.book,
      params.chapter,
    );
    setCacheControl(res, ttlSeconds);
    return value;
  }
}

// private: the answer is for this user's phone only
function setCacheControl(res: Response, ttlSeconds: number): void {
  const seconds = Math.min(Math.floor(ttlSeconds), MAX_PHONE_CACHE_SECONDS);
  res.setHeader(
    'Cache-Control',
    seconds > 0 ? `private, max-age=${seconds}` : 'private, no-store',
  );
}
