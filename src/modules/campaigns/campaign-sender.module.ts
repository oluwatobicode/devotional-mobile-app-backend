import { Module } from '@nestjs/common';
import {
  CAMPAIGN_CLOCK,
  CampaignSenderService,
  systemCampaignClock,
} from './campaign-sender.service';

// staff campaign sender; tests pin CAMPAIGN_CLOCK
@Module({
  providers: [
    CampaignSenderService,
    { provide: CAMPAIGN_CLOCK, useValue: systemCampaignClock },
  ],
  exports: [CampaignSenderService],
})
export class CampaignSenderModule {}
