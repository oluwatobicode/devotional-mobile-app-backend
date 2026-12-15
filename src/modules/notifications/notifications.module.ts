import { Module } from '@nestjs/common';
import { InboxController } from './inbox.controller';
import { InboxService } from './inbox.service';
import { NotificationsService } from './notifications.service';

/**
 * Inbox and notifications, API side (block 4.3): GET /me/inbox, and `NotificationsService`
 * for feature modules (nudges, gaps, requests, invites) to call `notify(tx, …)` inside their
 * own transaction. The sender lives in the worker (PushSenderModule, src/jobs/push.job.ts).
 */
@Module({
  controllers: [InboxController],
  providers: [InboxService, NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
