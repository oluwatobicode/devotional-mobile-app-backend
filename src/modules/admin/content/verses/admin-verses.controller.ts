import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../../common/types/request.types';
import type {
  AdminPage,
  AdminVerse,
  AdminVerseStats,
} from '../../../../types/admin-content.types';
import { Audit } from '../../audit/audit.decorators';
import { Staff } from '../../guards/staff.decorator';
import {
  adminVerseApproveSchema,
  adminVerseCreateSchema,
  adminVerseListSchema,
  adminVersePatchSchema,
  type AdminVerseApprove,
  type AdminVerseCreate,
  type AdminVerseListQuery,
  type AdminVersePatch,
} from './admin-verses.dto';
import { AdminVersesService } from './admin-verses.service';

// The verse library (block 5.3). Content editors and super admins.
@ApiTags('admin: content')
@Staff('CONTENT_EDITOR')
@Controller('admin/verses')
export class AdminVersesController {
  constructor(private readonly verses: AdminVersesService) {}

  @Get()
  @ApiOperation({
    summary:
      'The verse library by reference, with picks and feedback per verse; filters; cursor pages',
  })
  list(
    @Query(new ZodValidationPipe(adminVerseListSchema))
    query: AdminVerseListQuery,
  ): Promise<AdminPage<AdminVerse>> {
    return this.verses.list(query);
  }

  @Get('stats')
  @ApiOperation({
    summary:
      'Counts by status, times picked (all time, last 30 days), feedback by kind, "spoke to me" rate',
  })
  stats(): Promise<AdminVerseStats> {
    return this.verses.stats();
  }

  @Get(':id')
  @ApiNotFoundResponse({ description: 'VERSE_NOT_FOUND' })
  get(@Param('id') id: string): Promise<AdminVerse> {
    return this.verses.get(id);
  }

  @Post()
  @Audit('verse.create', { type: 'verse' })
  @ApiOperation({ summary: 'Add a verse (as DRAFT)' })
  @ApiConflictResponse({ description: 'VERSE_EXISTS' })
  create(
    @Body(new ZodValidationPipe(adminVerseCreateSchema)) body: AdminVerseCreate,
    @Req() req: AppRequest,
  ): Promise<AdminVerse> {
    return this.verses.create(body, req);
  }

  @Patch(':id')
  @Audit('verse.update', { type: 'verse' })
  @ApiOperation({
    summary:
      'Edit text, thought, themes, seasons, or move to DRAFT / RETIRED. New text or thought on an approved verse sends it back to DRAFT.',
  })
  @ApiNotFoundResponse({ description: 'VERSE_NOT_FOUND' })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminVersePatchSchema)) body: AdminVersePatch,
    @Req() req: AppRequest,
  ): Promise<AdminVerse> {
    return this.verses.update(id, body, req);
  }

  @Post(':id/approve')
  @Audit('verse.approve', { type: 'verse' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Approve a verse for the word of the day. `expectedUpdatedAt` (required): the verse’s `updatedAt` as the reviewer saw it. `reviewedBy`: the reviewing pastor; default the staff member.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['expectedUpdatedAt'],
      properties: {
        expectedUpdatedAt: {
          type: 'string',
          format: 'date-time',
          example: '2026-12-16T09:30:00.000Z',
        },
        reviewedBy: { type: 'string', example: 'Pastor Tunde' },
      },
    },
  })
  @ApiNotFoundResponse({ description: 'VERSE_NOT_FOUND' })
  @ApiBadRequestResponse({
    description:
      'VERSE_INCOMPLETE: needs text, a thought and a theme; VALIDATION_FAILED: no expectedUpdatedAt',
  })
  @ApiConflictResponse({
    description:
      'VERSE_CHANGED: the verse changed since the reviewer opened it',
  })
  approve(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminVerseApproveSchema))
    body: AdminVerseApprove,
    @Req() req: AppRequest,
  ): Promise<AdminVerse> {
    return this.verses.approve(id, body, req);
  }
}
