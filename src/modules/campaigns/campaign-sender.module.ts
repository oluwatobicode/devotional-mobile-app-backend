import { Module } from '@nestjs/common';
import {
  CAMPAIGN_CLOCK,
  CampaignSenderService,
  systemCampaignClock,
} from './campaign-sender.service';

/**
 * The staff campaign sender (block 5.6). Imported by the worker's `campaign-sender` job; tests
 * import it next to AppModule and pin `CAMPAIGN_CLOCK`. Needs Prisma (global).
 */
@Module({
  providers: [
    CampaignSenderService,
    { provide: CAMPAIGN_CLOCK, useValue: systemCampaignClock },
  ],
  exports: [CampaignSenderService],
})
export class CampaignSenderModule {}
