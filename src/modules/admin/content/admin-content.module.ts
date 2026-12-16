import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ENGAGEMENT_QUEUE } from '../../../jobs/engagement.queue';
import { SERMON_SYNC_QUEUE } from '../../../jobs/sermon-sync.queue';
import { AppStatusModule } from '../../app-status/app-status.module';
import { AdminModule } from '../admin.module';
import { AdminChallengesController } from './challenges/admin-challenges.controller';
import { AdminChallengesService } from './challenges/admin-challenges.service';
import { AdminEngagementController } from './engagement/admin-engagement.controller';
import { AdminPlansController } from './plans/admin-plans.controller';
import { AdminPlansService } from './plans/admin-plans.service';
import { AdminSermonsController } from './sermons/admin-sermons.controller';
import { AdminSermonsService } from './sermons/admin-sermons.service';
import { AdminSettingsController } from './settings/admin-settings.controller';
import { AdminSettingsService } from './settings/admin-settings.service';
import { AdminVersesController } from './verses/admin-verses.controller';
import { AdminVersesService } from './verses/admin-verses.service';

/**
 * The staff panel's content area (block 5.3, docs/backend.md §19): sermons and today's sermon,
 * challenges, reading plans, the verse library, app status, and "run now" for the sermon sync
 * and engagement jobs (added to the worker's queues; the API never processes them).
 */
@Module({
  imports: [
    AdminModule,
    AppStatusModule,
    BullModule.registerQueue(
      { name: SERMON_SYNC_QUEUE },
      { name: ENGAGEMENT_QUEUE },
    ),
  ],
  controllers: [
    AdminSermonsController,
    AdminChallengesController,
    AdminPlansController,
    AdminVersesController,
    AdminSettingsController,
    AdminEngagementController,
  ],
  providers: [
    AdminSermonsService,
    AdminChallengesService,
    AdminPlansService,
    AdminVersesService,
    AdminSettingsService,
  ],
})
export class AdminContentModule {}
