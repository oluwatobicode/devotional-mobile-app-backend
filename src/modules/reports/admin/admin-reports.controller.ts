import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type {
  AppRequest,
  StaffContext,
} from '../../../common/types/request.types';
import type {
  ModerationResult,
  ReportDetail,
  ReportGroup,
} from '../../../types/report.types';
import { AuditView } from '../../admin/audit/audit.decorators';
import { CurrentStaff } from '../../admin/guards/current-staff.decorator';
import { Staff } from '../../admin/guards/staff.decorator';
import {
  listReportsQuerySchema,
  ModerationActionBodyDto,
  moderationActionSchema,
  REPORT_PAGE_DEFAULT,
  REPORT_PAGE_MAX,
  type ListReportsQuery,
  type ModerationActionInput,
} from '../dto/admin-report.dto';
import { AdminReportsService } from './admin-reports.service';

const REPORT_ID = { name: 'id', format: 'uuid' } as const;

/**
 * Reports and moderation for staff (block 5.5), `/v1/admin/reports`. Moderators and super
 * admins. Writes are audited inside their transaction (`report.<action>`,
 * `report.dismiss`); the detail is audited as `report.view`.
 */
@ApiTags('admin')
@Staff('MODERATOR')
@ApiNotFoundResponse({ description: 'REPORT_NOT_FOUND' })
@Controller('admin/reports')
export class AdminReportsController {
  constructor(private readonly reports: AdminReportsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Reported items, grouped: the reports with one status (default open) per item, newest activity first, with counts per item. No text anyone wrote.',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['open', 'actioned', 'dismissed'],
  })
  @ApiQuery({
    name: 'targetType',
    required: false,
    enum: ['testimony', 'request', 'circle', 'user'],
  })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `1–${REPORT_PAGE_MAX}, default ${REPORT_PAGE_DEFAULT}`,
  })
  @ApiOkResponse({ description: '{ items: ReportGroup[], nextCursor }' })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  list(
    @Query(new ZodValidationPipe(listReportsQuerySchema))
    query: ListReportsQuery,
  ): Promise<{ items: ReportGroup[]; nextCursor: string | null }> {
    return this.reports.list(query);
  }

  @Get(':id')
  @AuditView('report')
  @ApiOperation({
    summary:
      'One report’s item: its words (testimonies and requests, decrypted for this view), every report on it with the reporter and their note. Audited (report.view).',
  })
  @ApiParam(REPORT_ID)
  @ApiOkResponse({ description: 'ReportDetail' })
  detail(
    @Param('id') id: string,
    @Req() req: AppRequest,
  ): Promise<ReportDetail> {
    return this.reports.detail(id, req);
  }

  @Post(':id/action')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Act on the reported item: hide / unhide (testimonies, requests), remove_member, close_circle, suspend_user. Resolves every open report on the item.',
  })
  @ApiParam(REPORT_ID)
  @ApiBody({ type: ModerationActionBodyDto })
  @ApiOkResponse({ description: 'ModerationResult' })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED / REPORT_ACTION_INVALID',
  })
  @ApiNotFoundResponse({
    description:
      'REPORT_NOT_FOUND / REPORT_TARGET_GONE / CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND',
  })
  act(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(moderationActionSchema))
    body: ModerationActionInput,
    @CurrentStaff() staff: StaffContext,
    @Req() req: AppRequest,
  ): Promise<ModerationResult> {
    return this.reports.act(id, body, staff, req);
  }

  @Post(':id/dismiss')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Nothing wrong: dismisses every open report on the item, and brings back a testimony or request that three reports hid.',
  })
  @ApiParam(REPORT_ID)
  @ApiOkResponse({ description: 'ModerationResult' })
  @ApiConflictResponse({ description: 'REPORT_ALREADY_RESOLVED' })
  dismiss(
    @Param('id') id: string,
    @CurrentStaff() staff: StaffContext,
    @Req() req: AppRequest,
  ): Promise<ModerationResult> {
    return this.reports.dismiss(id, staff, req);
  }
}
