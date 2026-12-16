import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { CAMPAIGN_QUEUE } from '../../../jobs/campaign-sender.queue';
import { EngagementModule } from '../../engagement/engagement.module';
import { AdminModule } from '../admin.module';
import { AdminOverviewController } from '../overview/admin-overview.controller';
import { AdminOverviewService } from '../overview/admin-overview.service';
import { AdminCampaignsController } from './admin-campaigns.controller';
import { AdminCampaignsService } from './admin-campaigns.service';

// staff overview and campaigns module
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
