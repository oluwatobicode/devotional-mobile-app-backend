import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { LoggerModule } from 'nestjs-pino';
import { CommonModule } from './common/common.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { SessionGuard } from './common/guards/session.guard';
import { UserThrottlerGuard } from './common/throttle/user-throttler.guard';
import { loggerConfig } from './config/logger.config';
import { QueueModule } from './jobs/queue.module';
import { MailModule } from './mail/mail.module';
import { AppStatusModule } from './modules/app-status/app-status.module';
import { MaintenanceGuard } from './modules/app-status/maintenance.guard';
import { AuthModule } from './modules/auth/auth.module';
import { ChallengesModule } from './modules/challenges/challenges.module';
import { CirclesModule } from './modules/circles/circles.module';
import { SocialAuthModule } from './modules/auth/social-auth.module';
import { HealthModule } from './modules/health/health.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PlansModule } from './modules/plans/plans.module';
import { PrismaModule } from './prisma/prisma.module';
import { SermonsModule } from './modules/sermons/sermons.module';
import { SyncModule } from './modules/sync/sync.module';
import { RedisModule } from './redis/redis.module';
import { UsersModule } from './modules/users/users.module';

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
    SyncModule,
    PlansModule,
    ChallengesModule,
    CirclesModule,
    NotificationsModule,
  ],
  // Global guards, all registered here so their order is explicit (Nest runs
  // them in this order):
  //  1. maintenance: 503 before anything else, even for a bad token;
  //  2. session: 401 unless @Public(); sets req.auth;
  //  3. rate limit: per user when req.auth is set, else per IP.
  providers: [
    { provide: APP_GUARD, useClass: MaintenanceGuard },
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_GUARD, useClass: UserThrottlerGuard },
  ],
})
export class AppModule {}
