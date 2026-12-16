import { Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Queue } from 'bullmq';
import {
  ENGAGEMENT_JOB,
  ENGAGEMENT_JOB_OPTIONS,
  ENGAGEMENT_QUEUE,
} from '../../../../jobs/engagement.queue';
import type { QueuedJob } from '../../../../types/admin-content.types';
import { Audit } from '../../audit/audit.decorators';
import { Staff } from '../../guards/staff.decorator';
import { queueRunNow } from '../run-now';

/** Fixed id of the staff "run now" engagement job (one at a time). */
export const ENGAGEMENT_RUN_NOW_JOB_ID = 'engagement-run-now';

/** Recompute engagement now (block 5.1's job). Super admins only: it reads every user. */
@ApiTags('admin: content')
@Controller('admin/engagement')
export class AdminEngagementController {
  constructor(@InjectQueue(ENGAGEMENT_QUEUE) private readonly queue: Queue) {}

  @Post('run')
  @Staff() // super admins only
  @Audit('engagement.run-now')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Recompute every user’s engagement now: adds a run-now job for the worker. `queued: false` when one is already waiting or running.',
  })
  run(): Promise<QueuedJob> {
    return queueRunNow(
      this.queue,
      ENGAGEMENT_JOB.RUN_NOW,
      ENGAGEMENT_RUN_NOW_JOB_ID,
      {
        attempts: ENGAGEMENT_JOB_OPTIONS.attempts,
        backoff: { ...ENGAGEMENT_JOB_OPTIONS.backoff },
      },
    );
  }
}
