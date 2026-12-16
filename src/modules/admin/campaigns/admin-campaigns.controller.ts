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
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../common/types/request.types';
import type {
  AdminCampaign,
  AdminCampaignDetail,
  AdminCampaignPage,
  CampaignAudiencePreview,
} from '../../../types/admin-campaigns.types';
import { Audit, NoAudit } from '../audit/audit.decorators';
import { Staff } from '../guards/staff.decorator';
import {
  createCampaignSchema,
  listCampaignsQuerySchema,
  previewAudienceSchema,
  scheduleCampaignSchema,
  updateCampaignSchema,
  type CreateCampaign,
  type ListCampaignsQuery,
  type PreviewAudience,
  type ScheduleCampaign,
  type UpdateCampaign,
} from './admin-campaigns.dto';
import { AdminCampaignsService } from './admin-campaigns.service';

/**
 * Staff campaigns (block 5.6), `/v1/admin/campaigns`. Content editors write drafts, preview
 * the audience and cancel; only super admins schedule or send (a message to every phone is
 * the biggest thing the panel can do), or edit a scheduled campaign, except that content
 * editors may do all three for a **staff-only** audience (a test send; Phase 5 review).
 * Every write is audited in its transaction.
 */
@ApiTags('admin')
@Staff('CONTENT_EDITOR')
@ApiNotFoundResponse({ description: 'CAMPAIGN_NOT_FOUND' })
@Controller('admin/campaigns')
export class AdminCampaignsController {
  constructor(private readonly campaigns: AdminCampaignsService) {}

  @Get()
  @ApiOperation({ summary: 'Campaigns, newest first (cursor pages)' })
  list(
    @Query(new ZodValidationPipe(listCampaignsQuerySchema))
    query: ListCampaignsQuery,
  ): Promise<AdminCampaignPage> {
    return this.campaigns.list(query);
  }

  @Post('audience')
  @NoAudit() // a count: changes nothing
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'How many people an audience reaches now (before saving a draft): total, suspended, opted out, with a device, reachable',
  })
  previewAudience(
    @Body(new ZodValidationPipe(previewAudienceSchema)) body: PreviewAudience,
  ): Promise<CampaignAudiencePreview> {
    return this.campaigns.preview(body.audience, body.channel ?? null);
  }

  @Get(':id')
  @ApiOperation({ summary: 'A campaign with its delivery stats' })
  get(@Param('id') id: string): Promise<AdminCampaignDetail> {
    return this.campaigns.get(id);
  }

  @Get(':id/audience')
  @ApiOperation({ summary: 'How many people a saved campaign reaches now' })
  previewSaved(@Param('id') id: string): Promise<CampaignAudiencePreview> {
    return this.campaigns.previewSaved(id);
  }

  @Post()
  @Audit('campaign.create', { type: 'campaign' })
  @ApiOperation({
    summary:
      'A new draft: title, body, channel (PUSH, INBOX, PUSH_AND_INBOX), optional deep link (an app screen), audience',
  })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  create(
    @Body(new ZodValidationPipe(createCampaignSchema)) body: CreateCampaign,
    @Req() req: AppRequest,
  ): Promise<AdminCampaign> {
    return this.campaigns.create(body, req);
  }

  @Patch(':id')
  @Audit('campaign.update', { type: 'campaign' })
  @ApiOperation({ summary: 'Edit a draft or a scheduled campaign' })
  @ApiConflictResponse({ description: 'CAMPAIGN_NOT_EDITABLE' })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateCampaignSchema)) body: UpdateCampaign,
    @Req() req: AppRequest,
  ): Promise<AdminCampaign> {
    return this.campaigns.update(id, body, req);
  }

  @Post(':id/schedule')
  // Super admins; content editors only for a staff-only audience (checked by the service).
  @Staff('CONTENT_EDITOR')
  @Audit('campaign.schedule', { type: 'campaign' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send at a future time (at most 90 days ahead); again to move it',
  })
  @ApiBadRequestResponse({ description: 'CAMPAIGN_TIME_INVALID' })
  @ApiConflictResponse({ description: 'CAMPAIGN_NOT_EDITABLE' })
  schedule(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(scheduleCampaignSchema)) body: ScheduleCampaign,
    @Req() req: AppRequest,
  ): Promise<AdminCampaign> {
    return this.campaigns.schedule(id, body.at, req);
  }

  @Post(':id/send')
  // Super admins; content editors only for a staff-only audience (checked by the service).
  @Staff('CONTENT_EDITOR')
  @Audit('campaign.send', { type: 'campaign' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Send now: due at once; the worker starts it within seconds (status SCHEDULED → SENDING → SENT)',
  })
  @ApiConflictResponse({ description: 'CAMPAIGN_NOT_EDITABLE' })
  send(
    @Param('id') id: string,
    @Req() req: AppRequest,
  ): Promise<AdminCampaign> {
    return this.campaigns.sendNow(id, req);
  }

  @Post(':id/cancel')
  @Audit('campaign.cancel', { type: 'campaign' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Stop a draft, a scheduled or a sending campaign: recipients not reached yet are skipped',
  })
  @ApiConflictResponse({ description: 'CAMPAIGN_FINISHED' })
  cancel(
    @Param('id') id: string,
    @Req() req: AppRequest,
  ): Promise<AdminCampaignDetail> {
    return this.campaigns.cancel(id, req);
  }
}
