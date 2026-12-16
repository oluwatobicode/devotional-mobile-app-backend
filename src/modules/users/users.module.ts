import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/mail.module';
import { AuthModule } from '../auth/auth.module';
import { SocialAuthModule } from '../auth/social-auth.module';
import { AccountConfirmService } from './account-confirm.service';
import { AccountDeletionService } from './account-deletion.service';
import { AccountService } from './account.service';
import { APPLE_REVOKE_QUEUE } from './apple-revoke.queue';
import { ChangePasswordLockoutService } from './change-password-lockout.service';
import { MeController } from './me.controller';

/**
 * The signed-in user's own account: /me (block 2.6) and deleting it (2.7).
 * Registers the `apple-revoke` queue; the worker processes it
 * (AppleRevokeWorkerModule).
 */
@Module({
  imports: [
    AuthModule,
    SocialAuthModule,
    MailModule,
    BullModule.registerQueue({ name: APPLE_REVOKE_QUEUE }),
  ],
  controllers: [MeController],
  providers: [
    AccountService,
    AccountConfirmService,
    AccountDeletionService,
    ChangePasswordLockoutService,
  ],
  // Staff delete accounts through the same path (block 5.4).
  exports: [AccountDeletionService],
})
export class UsersModule {}
