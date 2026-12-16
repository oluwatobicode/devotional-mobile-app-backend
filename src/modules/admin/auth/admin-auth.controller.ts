import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../../common/decorators/public.decorator';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type {
  AppRequest,
  StaffContext,
} from '../../../common/types/request.types';
import type {
  AdminMe,
  AdminSession,
  AdminSignInStep,
} from '../../../types/admin.types';
import { deviceInfo } from '../../auth/auth.controller';
import { SignInBodyDto } from '../../auth/dto/auth-docs.dto';
import { Audit, NoAudit } from '../audit/audit.decorators';
import { CurrentStaff } from '../guards/current-staff.decorator';
import { AnyStaff } from '../guards/staff.decorator';
import { AdminAuthService, type AdminClientInfo } from './admin-auth.service';
import {
  AdminMeDto,
  AdminSessionDto,
  AdminSignInStepDto,
  AdminTotpBodyDto,
} from './dto/admin-auth-docs.dto';
import {
  adminSignInSchema,
  adminTotpSchema,
  type AdminSignInInput,
  type AdminTotpInput,
} from './dto/admin-auth.dto';

export const ADMIN_AUTH_RATE_LIMITS = {
  signIn: { default: { limit: 20, ttl: 60_000 } },
  totp: { default: { limit: 20, ttl: 60_000 } },
} as const;

@ApiTags('admin')
@Controller('admin')
export class AdminAuthController {
  constructor(private readonly adminAuth: AdminAuthService) {}

  @Post('auth/sign-in')
  @Public()
  @NoAudit()
  @HttpCode(HttpStatus.OK)
  @Throttle(ADMIN_AUTH_RATE_LIMITS.signIn)
  @ApiOperation({
    summary:
      'Staff sign-in, step 1: email + password. Answers with the next step (a TOTP code, or two-factor setup on first sign-in), never a session.',
  })
  @ApiBody({ type: SignInBodyDto })
  @ApiOkResponse({ type: AdminSignInStepDto })
  @ApiUnauthorizedResponse({
    description:
      'WRONG_CREDENTIALS: wrong email or password, or not staff (one answer for all)',
  })
  @ApiTooManyRequestsResponse({
    description: 'TOO_MANY_ATTEMPTS: 5 failures per email + IP → 15 minutes',
  })
  signIn(
    @Body(new ZodValidationPipe(adminSignInSchema)) body: AdminSignInInput,
    @Req() req: AppRequest,
  ): Promise<AdminSignInStep> {
    return this.adminAuth.signIn(body, clientInfo(req));
  }

  @Post('auth/totp')
  @Public()
  @NoAudit() // writes its own rows: staff.sign-in (and staff.totp-enabled)
  @HttpCode(HttpStatus.OK)
  @Throttle(ADMIN_AUTH_RATE_LIMITS.totp)
  @ApiOperation({
    summary:
      'Staff sign-in, step 2: the 6-digit code from the authenticator app with the ticket from step 1. The first right code after setup turns two-factor on. Returns a 12-hour staff token (no refresh).',
  })
  @ApiBody({ type: AdminTotpBodyDto })
  @ApiOkResponse({ type: AdminSessionDto })
  @ApiUnauthorizedResponse({
    description:
      'TOTP_INVALID (wrong code), TOTP_REUSED (code already used), ADMIN_SIGN_IN_EXPIRED (ticket unknown, used or older than 10 minutes)',
  })
  @ApiTooManyRequestsResponse({
    description: 'TOO_MANY_ATTEMPTS: 5 wrong codes → 15 minutes',
  })
  totp(
    @Body(new ZodValidationPipe(adminTotpSchema)) body: AdminTotpInput,
    @Req() req: AppRequest,
  ): Promise<AdminSession> {
    return this.adminAuth.verifyTotp(body, clientInfo(req), req);
  }

  @Post('auth/sign-out')
  @AnyStaff()
  @Audit('staff.sign-out')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'End this staff session at once' })
  @ApiNoContentResponse()
  async signOut(@CurrentStaff() staff: StaffContext): Promise<void> {
    await this.adminAuth.signOut(staff);
  }

  @Get('me')
  @AnyStaff()
  @ApiOperation({
    summary: 'The signed-in staff member, their role and when the session ends',
  })
  @ApiOkResponse({ type: AdminMeDto })
  me(@CurrentStaff() staff: StaffContext): Promise<AdminMe> {
    return this.adminAuth.me(staff);
  }
}

function clientInfo(req: AppRequest): AdminClientInfo {
  return {
    ip: req.ip ?? req.socket.remoteAddress ?? 'unknown',
    ...deviceInfo(req),
  };
}
