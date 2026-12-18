import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import type { WordOfTheDayView } from '../../types/word-of-the-day.types';
import {
  WordFeedbackBodyDto,
  type WordFeedbackInput,
  wordFeedbackSchema,
  type WordQuery,
  wordQuerySchema,
  WordOfTheDayResponseDto,
} from './dto/word-of-the-day.dto';
import { WordOfTheDayService } from './word-of-the-day.service';

// personal word of the day (backend.md §12.9)
@ApiTags('me')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@Controller('me/word-of-the-day')
export class WordOfTheDayController {
  constructor(private readonly words: WordOfTheDayService) {}

  @Get()
  @ApiOperation({
    summary:
      'Your verse for a day (yesterday, today or tomorrow on your clock; default today). The same verse all day; worked out and saved on the first ask if the morning job hasn’t yet.',
  })
  @ApiQuery({ name: 'date', required: false, example: '2026-12-16' })
  @ApiOkResponse({ type: WordOfTheDayResponseDto })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED / WORD_DATE_OUT_OF_RANGE',
  })
  @ApiNotFoundResponse({ description: 'WORD_NOT_AVAILABLE' })
  get(
    @CurrentUser() auth: AuthContext,
    @Query(new ZodValidationPipe(wordQuerySchema)) query: WordQuery,
  ): Promise<WordOfTheDayView> {
    return this.words.get(auth.userId, query.date);
  }

  @Post('feedback')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Tell us how a word landed: spoke_to_me, saved, shared or skipped. Only for verses that were your word. Safe to repeat: a repeat only refreshes its time.',
  })
  @ApiBody({ type: WordFeedbackBodyDto })
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  @ApiNotFoundResponse({ description: 'VERSE_NOT_FOUND' })
  async feedback(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(wordFeedbackSchema)) body: WordFeedbackInput,
  ): Promise<void> {
    await this.words.feedback(auth.userId, body.verseId, body.kind);
  }
}
