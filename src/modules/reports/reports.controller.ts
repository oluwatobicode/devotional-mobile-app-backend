import { Body, Controller, HttpStatus, Post, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Idempotent } from '../../common/idempotency/idempotent.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import type { ReportReceipt } from '../../types/report.types';
import {
  createReportSchema,
  CreateReportBodyDto,
  ReportReceiptResponseDto,
  type CreateReportInput,
} from './dto/report.dto';
import { REPORT_RATE_LIMIT } from './report-rules';
import { ReportsService } from './reports.service';

/** Reporting from the app (block 5.5). Signed in. */
@ApiTags('reports')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Post()
  @Idempotent()
  @Throttle(REPORT_RATE_LIMIT)
  @ApiOperation({
    summary:
      'Report a testimony, prayer request, circle or person you can see. One open report per person and item: reporting again returns yours (200). Three people reporting a testimony or request hide it until staff look. Needs an Idempotency-Key.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: CreateReportBodyDto })
  @ApiCreatedResponse({ type: ReportReceiptResponseDto })
  @ApiOkResponse({
    type: ReportReceiptResponseDto,
    description: 'You already have an open report on it; nothing changed',
  })
  @ApiBadRequestResponse({
    description:
      'VALIDATION_FAILED / CANNOT_REPORT_OWN / IDEMPOTENCY_KEY_INVALID',
  })
  @ApiNotFoundResponse({
    description:
      'TESTIMONY_NOT_FOUND / REQUEST_NOT_FOUND / CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND: not there, or not something you can see',
  })
  @ApiConflictResponse({ description: 'REQUEST_IN_PROGRESS' })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  async create(
    @CurrentUser() user: AuthContext,
    @Body(new ZodValidationPipe(createReportSchema)) body: CreateReportInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReportReceipt> {
    const { report, created } = await this.reports.create(user.userId, body);
    if (!created) res.status(HttpStatus.OK);
    return report;
  }
}
