import { Module } from '@nestjs/common';
import {
  ENGAGEMENT_CLOCK,
  EngagementService,
  systemEngagementClock,
} from './engagement.service';

/**
 * Engagement (block 5.1): `EngagementService.run()` fills `UserEngagement`, `segmentCounts()`
 * reads it. Used by the worker's `engagement` job and the `engagement:run` script; the admin
 * overview and campaigns (5.6) can import it. Needs Prisma (global).
 */
@Module({
  providers: [
    EngagementService,
    { provide: ENGAGEMENT_CLOCK, useValue: systemEngagementClock },
  ],
  exports: [EngagementService],
})
export class EngagementModule {}
