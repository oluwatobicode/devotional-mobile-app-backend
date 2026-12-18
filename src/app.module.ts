import { Module } from '@nestjs/common';
import { APP_GUARD, APP_PIPE } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { LoggerModule } from 'nestjs-pino';
import { CommonModule } from './common/common.module';
import { NoNulPipe } from './common/pipes/no-nul.pipe';
import { AdminModule } from './modules/admin/admin.module';
import { AdminCampaignsModule } from './modules/admin/campaigns/admin-campaigns.module';
import { AdminContentModule } from './modules/admin/content/admin-content.module';
import { AdminGuard } from './modules/admin/guards/admin.guard';
import { AdminUsersModule } from './modules/admin/users/admin-users.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { SessionGuard } from './common/guards/session.guard';
import { UserThrottlerGuard } from './common/throttle/user-throttler.guard';
import { loggerConfig } from './config/logger.config';
import { QueueModule } from './jobs/queue.module';
import { MailModule } from './mail/mail.module';
import { AppStatusModule } from './modules/app-status/app-status.module';
import { MaintenanceGuard } from './modules/app-status/maintenance.guard';
import { AuthModule } from './modules/auth/auth.module';
import { BibleModule } from './modules/bible/bible.module';
import { ChallengesModule } from './modules/challenges/challenges.module';
import { CirclesModule } from './modules/circles/circles.module';
import { SocialAuthModule } from './modules/auth/social-auth.module';
import { HealthModule } from './modules/health/health.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PlansModule } from './modules/plans/plans.module';
import { PrismaModule } from './prisma/prisma.module';
import { ReportsModule } from './modules/reports/reports.module';
import { SermonsModule } from './modules/sermons/sermons.module';
import { SyncModule } from './modules/sync/sync.module';
import { RedisModule } from './redis/redis.module';
import { UsersModule } from './modules/users/users.module';
import { WordOfTheDayModule } from './modules/word-of-the-day/word-of-the-day.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    LoggerModule.forRoot(loggerConfig),
    PrismaModule,
    RedisModule,
    QueueModule,
    MailModule,
    CommonModule,
    CryptoModule,
    HealthModule,
    AppStatusModule,
    AuthModule,
    SocialAuthModule,
    UsersModule,
    SermonsModule,
    BibleModule,
    SyncModule,
    PlansModule,
    ChallengesModule,
    CirclesModule,
    NotificationsModule,
    AdminModule,
    AdminContentModule,
    AdminUsersModule,
    ReportsModule,
    AdminCampaignsModule,
    WordOfTheDayModule,
  ],
  // global guards, in run order: maintenance → session → admin → rate limit
  providers: [
    { provide: APP_PIPE, useClass: NoNulPipe },
    { provide: APP_GUARD, useClass: MaintenanceGuard },
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_GUARD, useClass: AdminGuard },
    { provide: APP_GUARD, useClass: UserThrottlerGuard },
  ],
})
export class AppModule {}
