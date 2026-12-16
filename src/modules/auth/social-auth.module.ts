import { Module } from '@nestjs/common';
import { AppleAuthService } from './apple-auth.service';
import { AuthModule } from './auth.module';
import { GoogleAuthService } from './google-auth.service';
import { SocialAuthController } from './social-auth.controller';
import { SocialAuthService } from './social-auth.service';

// google and apple sign-in; exports services for deletion and re-checks
@Module({
  imports: [AuthModule],
  controllers: [SocialAuthController],
  providers: [SocialAuthService, GoogleAuthService, AppleAuthService],
  exports: [GoogleAuthService, AppleAuthService],
})
export class SocialAuthModule {}
