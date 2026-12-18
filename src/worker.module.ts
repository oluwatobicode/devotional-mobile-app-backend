import { Module } from '@nestjs/common';
import { SentryModule } from '@sentry/nestjs/setup';
import { LoggerModule } from 'nestjs-pino';
import { loggerConfig } from './config/logger.config';
import { CampaignSenderJobModule } from './jobs/campaign-sender.job';
import { CircleEveningJobModule } from './jobs/circle-evening.job';
import { CleanupJobModule } from './jobs/cleanup.job';
import { EngagementJobModule } from './jobs/engagement.job';
import { PushJobModule } from './jobs/push.job';
import { QueueModule } from './jobs/queue.module';
import { SermonSyncJobModule } from './jobs/sermon-sync.job';
import { WordOfTheDayJobModule } from './jobs/word-of-the-day.job';
import { MailWorkerModule } from './mail/mail.processor';
import { AppleRevokeWorkerModule } from './modules/users/apple-revoke.processor';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    LoggerModule.forRoot(loggerConfig),
    PrismaModule,
    RedisModule,
    QueueModule,
    SermonSyncJobModule,
    MailWorkerModule,
    AppleRevokeWorkerModule,
    CleanupJobModule,
    PushJobModule,
    CircleEveningJobModule,
    EngagementJobModule,
    CampaignSenderJobModule,
    WordOfTheDayJobModule,
  ],
})
export class WorkerModule {}
