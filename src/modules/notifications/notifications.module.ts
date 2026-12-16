import { Module } from '@nestjs/common';
import { InboxController } from './inbox.controller';
import { InboxService } from './inbox.service';
import { NotificationsService } from './notifications.service';

// inbox and notify api side; sender lives in the worker
@Module({
  controllers: [InboxController],
  providers: [InboxService, NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
