import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../common/types/request.types';
import type { AuthResult } from '../../types/auth.types';
import { AUTH_RATE_LIMITS, deviceInfo } from './auth.controller';
import { AuthResponseDto } from './dto/auth-docs.dto';
import {
  AppleSignInBodyDto,
  GoogleSignInBodyDto,
} from './dto/social-auth-docs.dto';
import {
  appleSignInSchema,
  googleSignInSchema,
  type AppleSignInInput,
  type GoogleSignInInput,
} from './dto/social-auth.dto';
import { SocialAuthService } from './social-auth.service';

const LINKING =
  'A known Google/Apple account signs in its user. A new one whose email already has a Lamba account is linked only when both Google/Apple and Lamba have verified the email; otherwise 409 ACCOUNT_EXISTS. Otherwise a new account is made (no password).';

@ApiTags('auth')
@Controller('auth')
export class SocialAuthController {
  constructor(private readonly social: SocialAuthService) {}

  @Post('google')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.signIn)
  @ApiOperation({
    summary: 'Sign in (or sign up) with Google',
    description: LINKING,
  })
  @ApiBody({ type: GoogleSignInBodyDto })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({
    description:
      'SOCIAL_SIGN_IN_FAILED: the ID token was not valid for this app',
  })
  @ApiConflictResponse({
    description:
      'ACCOUNT_EXISTS: "This email already has a Lamba account. Please sign in with your email and password, or reset your password if you’ve forgotten it."',
  })
  @ApiBadRequestResponse({
    description: 'SOCIAL_EMAIL_MISSING: a first sign-in without an email',
  })
  @ApiServiceUnavailableResponse({
    description:
      'SIGN_IN_METHOD_UNAVAILABLE: Google sign-in is not set up on the server',
  })
  google(
    @Body(new ZodValidationPipe(googleSignInSchema)) body: GoogleSignInInput,
    @Req() req: AppRequest,
  ): Promise<AuthResult> {
    return this.social.signInWithGoogle(body, deviceInfo(req));
  }

  @Post('apple')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.signIn)
  @ApiOperation({
    summary: 'Sign in (or sign up) with Apple',
    description: `${LINKING} Apple sends the name only the first time: it is saved for a new account and never overwrites one. Later sign-ins may carry no email (only Apple's user id), which is normal. If the authorization code can't be exchanged, sign-in still succeeds.`,
  })
  @ApiBody({ type: AppleSignInBodyDto })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({
    description:
      'SOCIAL_SIGN_IN_FAILED: the identity token was not valid for this app',
  })
  @ApiConflictResponse({
    description:
      'ACCOUNT_EXISTS: "This email already has a Lamba account. Please sign in with your email and password, or reset your password if you’ve forgotten it."',
  })
  @ApiBadRequestResponse({
    description: 'SOCIAL_EMAIL_MISSING: a first sign-in without an email',
  })
  @ApiServiceUnavailableResponse({
    description:
      'SIGN_IN_METHOD_UNAVAILABLE: Sign in with Apple is not set up on the server',
  })
  apple(
    @Body(new ZodValidationPipe(appleSignInSchema)) body: AppleSignInInput,
    @Req() req: AppRequest,
  ): Promise<AuthResult> {
    return this.social.signInWithApple(body, deviceInfo(req));
  }
}
