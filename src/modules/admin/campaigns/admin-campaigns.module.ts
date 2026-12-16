import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { CAMPAIGN_QUEUE } from '../../../jobs/campaign-sender.queue';
import { EngagementModule } from '../../engagement/engagement.module';
import { AdminModule } from '../admin.module';
import { AdminOverviewController } from '../overview/admin-overview.controller';
import { AdminOverviewService } from '../overview/admin-overview.service';
import { AdminCampaignsController } from './admin-campaigns.controller';
import { AdminCampaignsService } from './admin-campaigns.service';

/**
 * The staff overview and campaigns (block 5.6, docs/backend.md §19). Needs AuditService and
 * the admin clock (AdminModule), segment counts (EngagementModule) and the `campaign-sender`
 * queue (to add "send now"; the worker sends, the API never does).
 */
@Module({
  imports: [
    AdminModule,
    EngagementModule,
    BullModule.registerQueue({ name: CAMPAIGN_QUEUE }),
  ],
  controllers: [AdminOverviewController, AdminCampaignsController],
  providers: [AdminOverviewService, AdminCampaignsService],
})
export class AdminCampaignsModule {}
