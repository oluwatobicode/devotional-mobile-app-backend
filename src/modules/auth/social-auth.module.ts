import { Module } from '@nestjs/common';
import { AppleAuthService } from './apple-auth.service';
import { AuthModule } from './auth.module';
import { GoogleAuthService } from './google-auth.service';
import { SocialAuthController } from './social-auth.controller';
import { SocialAuthService } from './social-auth.service';

/**
 * Google and Apple sign-in (block 2.5). Exports AppleAuthService so account
 * deletion (2.7) can revoke Sign in with Apple, and GoogleAuthService /
 * AppleAuthService for re-checking a fresh provider sign-in.
 */
@Module({
  imports: [AuthModule],
  controllers: [SocialAuthController],
  providers: [SocialAuthService, GoogleAuthService, AppleAuthService],
  exports: [GoogleAuthService, AppleAuthService],
})
export class SocialAuthModule {}
