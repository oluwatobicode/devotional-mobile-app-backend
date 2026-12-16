import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/mail.module';
import { PushTokensModule } from '../notifications/push-tokens.module';
import { AccessTokenService } from './access-token.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailVerificationService } from './email-verification.service';
import { PasswordResetService } from './password-reset.service';
import { SessionService } from './session.service';
import { SignInLockoutService } from './sign-in-lockout.service';

@Module({
  imports: [MailModule, PushTokensModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    AccessTokenService,
    SessionService,
    SignInLockoutService,
    EmailVerificationService,
    PasswordResetService,
  ],
  exports: [
    AuthService,
    AccessTokenService,
    SessionService,
    SignInLockoutService,
    EmailVerificationService,
  ],
})
export class AuthModule {}
