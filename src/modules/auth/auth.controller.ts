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
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AppRequest, AuthContext } from '../../common/types/request.types';
import type { AppUser, AuthResult } from '../../types/auth.types';
import { AuthService, type ClientInfo } from './auth.service';
import {
  AuthResponseDto,
  RefreshBodyDto,
  SignInBodyDto,
  SignUpBodyDto,
} from './dto/auth-docs.dto';
import {
  refreshSchema,
  signInSchema,
  signUpSchema,
  type RefreshInput,
  type SignInInput,
  type SignUpInput,
} from './dto/auth.dto';
import {
  ForgotPasswordBodyDto,
  OkResponseDto,
  ResetPasswordBodyDto,
  VerifiedUserResponseDto,
  VerifyEmailBodyDto,
} from './dto/email-auth-docs.dto';
import {
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
  type ForgotPasswordInput,
  type ResetPasswordInput,
  type VerifyEmailInput,
} from './dto/email-auth.dto';
import { EmailVerificationService } from './email-verification.service';
import { PasswordResetService } from './password-reset.service';
import type { SessionDevice } from './session.service';
import { PushTokenService } from '../notifications/push-token.service';

export const AUTH_RATE_LIMITS = {
  signUp: { default: { limit: 10, ttl: 60_000 } },
  signIn: { default: { limit: 20, ttl: 60_000 } },
  refresh: { default: { limit: 30, ttl: 60_000 } },
  verifyEmail: { default: { limit: 20, ttl: 60_000 } },
  resendVerifyEmail: { default: { limit: 3, ttl: 60 * 60_000 } },
  forgotPassword: { default: { limit: 10, ttl: 60_000 } },
  resetPassword: { default: { limit: 10, ttl: 60_000 } },
} as const;

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly verification: EmailVerificationService,
    private readonly passwordReset: PasswordResetService,
    private readonly pushTokens: PushTokenService,
  ) {}

  @Post('sign-up')
  @Public()
  @Throttle(AUTH_RATE_LIMITS.signUp)
  @ApiOperation({ summary: 'Create an account with email and password' })
  @ApiBody({ type: SignUpBodyDto })
  @ApiCreatedResponse({ type: AuthResponseDto })
  @ApiConflictResponse({ description: 'EMAIL_IN_USE: "Email already in use"' })
  signUp(
    @Body(new ZodValidationPipe(signUpSchema)) body: SignUpInput,
    @Req() req: AppRequest,
  ): Promise<AuthResult> {
    return this.auth.signUp(body, clientInfo(req));
  }

  @Post('sign-in')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.signIn)
  @ApiOperation({ summary: 'Sign in with email and password' })
  @ApiBody({ type: SignInBodyDto })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({
    description: 'WRONG_CREDENTIALS: "Wrong email or password"',
  })
  @ApiTooManyRequestsResponse({
    description: 'TOO_MANY_ATTEMPTS: 5 failures from this IP → 15 minutes',
  })
  signIn(
    @Body(new ZodValidationPipe(signInSchema)) body: SignInInput,
    @Req() req: AppRequest,
  ): Promise<AuthResult> {
    return this.auth.signIn(body, clientInfo(req));
  }

  @Post('refresh')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.refresh)
  @ApiOperation({
    summary:
      'Swap the refresh token for a new access + refresh token. Each refresh token works once; reusing one ends the session.',
  })
  @ApiBody({ type: RefreshBodyDto })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({ description: 'SESSION_EXPIRED: sign in again' })
  refresh(
    @Body(new ZodValidationPipe(refreshSchema)) body: RefreshInput,
  ): Promise<AuthResult> {
    return this.auth.refresh(body.refreshToken);
  }

  @Post('sign-out')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'End this session: its access and refresh tokens stop working at once, and the push token this session registered is removed',
  })
  @ApiNoContentResponse()
  @ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
  async signOut(@CurrentUser() auth: AuthContext): Promise<void> {
    await this.auth.signOut(auth);
    // After the session ends, so a 503 above leaves both in place.
    await this.pushTokens.removeForSession(auth);
  }

  @Post('verify-email')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.verifyEmail)
  @ApiOperation({
    summary:
      'Confirm the email address with the token from the verify link. Works signed out; each link works once, for 24 hours.',
  })
  @ApiBody({ type: VerifyEmailBodyDto })
  @ApiOkResponse({ type: VerifiedUserResponseDto })
  @ApiBadRequestResponse({
    description:
      'LINK_INVALID: unknown, expired or used link (one message for all)',
  })
  async verifyEmail(
    @Body(new ZodValidationPipe(verifyEmailSchema)) body: VerifyEmailInput,
  ): Promise<{ user: AppUser }> {
    return { user: await this.verification.verify(body.token) };
  }

  @Post('verify-email/resend')
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.resendVerifyEmail)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Send a new verify link (earlier links stop working). Does nothing if already verified. 3 an hour.',
  })
  @ApiOkResponse({ type: OkResponseDto })
  @ApiServiceUnavailableResponse({
    description: 'AUTH_UNAVAILABLE: the email could not be queued',
  })
  async resendVerifyEmail(
    @CurrentUser() auth: AuthContext,
  ): Promise<{ ok: true }> {
    await this.verification.resend(auth.userId);
    return { ok: true };
  }

  @Post('forgot-password')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.forgotPassword)
  @ApiOperation({
    summary:
      'Email a reset link. Always the same answer, whether or not the email has an account; at most 3 emails an hour per address.',
  })
  @ApiBody({ type: ForgotPasswordBodyDto })
  @ApiOkResponse({ type: OkResponseDto })
  async forgotPassword(
    @Body(new ZodValidationPipe(forgotPasswordSchema))
    body: ForgotPasswordInput,
  ): Promise<{ ok: true }> {
    await this.passwordReset.request(body.email);
    return { ok: true };
  }

  @Post('reset-password')
  @Public()
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_RATE_LIMITS.resetPassword)
  @ApiOperation({
    summary:
      'Set a new password with the token from the reset link (1 hour, once). Signs out every session; sign in again afterwards.',
  })
  @ApiBody({ type: ResetPasswordBodyDto })
  @ApiOkResponse({ type: OkResponseDto })
  @ApiBadRequestResponse({
    description:
      'LINK_INVALID (unknown, expired or used link) or WEAK_PASSWORD (the link still works)',
  })
  async resetPassword(
    @Body(new ZodValidationPipe(resetPasswordSchema)) body: ResetPasswordInput,
  ): Promise<{ ok: true }> {
    await this.passwordReset.reset(body.token, body.password);
    return { ok: true };
  }
}

export function deviceInfo(req: AppRequest): SessionDevice {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return typeof value === 'string' ? value : undefined;
  };
  return {
    userAgent: header('user-agent'),
    platform: header('x-app-platform'),
    appVersion: header('x-app-version'),
  };
}

function clientInfo(req: AppRequest): ClientInfo {
  return {
    ip: req.ip ?? req.socket.remoteAddress ?? 'unknown',
    ...deviceInfo(req),
  };
}
