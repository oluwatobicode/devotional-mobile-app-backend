import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import type { AppUser, MeResult } from '../../types/auth.types';
import { OkResponseDto } from '../auth/dto/email-auth-docs.dto';
import { AccountDeletionService } from './account-deletion.service';
import { AccountService } from './account.service';
import {
  deleteAccountSchema,
  type DeleteAccountInput,
} from './dto/delete-account.dto';
import {
  ChangePasswordBodyDto,
  DeleteAccountBodyDto,
  MeResponseDto,
  UpdateMeBodyDto,
  UserResponseDto,
} from './dto/me-docs.dto';
import {
  changePasswordSchema,
  updateMeSchema,
  type ChangePasswordInput,
  type UpdateMeInput,
} from './dto/me.dto';

/**
 * Per-user limits on the account writes. A profile save is rare, and each
 * email change sends two emails, so 10 per 15 minutes. Change password
 * and delete account also pause after 5 wrong passwords (one counter for both).
 */
export const ACCOUNT_RATE_LIMITS = {
  updateMe: { default: { limit: 10, ttl: 15 * 60_000 } },
  changePassword: { default: { limit: 10, ttl: 60 * 60_000 } },
  deleteAccount: { default: { limit: 10, ttl: 60 * 60_000 } },
} as const;

@ApiTags('me')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@Controller('me')
export class MeController {
  constructor(
    private readonly account: AccountService,
    private readonly deletion: AccountDeletionService,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      'The signed-in user (same shape as sign-in) and how they can sign in',
  })
  @ApiOkResponse({ type: MeResponseDto })
  getMe(@CurrentUser() auth: AuthContext): Promise<MeResult> {
    return this.account.getMe(auth.userId);
  }

  @Patch()
  @Throttle(ACCOUNT_RATE_LIMITS.updateMe)
  @ApiOperation({
    summary:
      'Change name, email, campus or time zone (send at least one). Changing the email needs currentPassword, or for accounts without a password a fresh Google / Apple sign-in; the new address must then be verified.',
  })
  @ApiBody({ type: UpdateMeBodyDto })
  @ApiOkResponse({ type: UserResponseDto })
  @ApiBadRequestResponse({
    description:
      'VALIDATION_FAILED, or for an email change: CURRENT_PASSWORD_REQUIRED, WRONG_PASSWORD ("That isn\'t your current password"; stays signed in), CONFIRM_WITH_PROVIDER (no password: send a fresh Google / Apple sign-in), PROVIDER_NOT_LINKED or REAUTH_FAILED',
  })
  @ApiConflictResponse({ description: 'EMAIL_IN_USE: "Email already in use"' })
  @ApiTooManyRequestsResponse({
    description:
      'TOO_MANY_ATTEMPTS: 5 wrong passwords (here, change password or delete account) → 15 minutes',
  })
  async updateMe(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(updateMeSchema)) body: UpdateMeInput,
  ): Promise<{ user: AppUser }> {
    return { user: await this.account.updateMe(auth.userId, body) };
  }

  @Post('password')
  @HttpCode(HttpStatus.OK)
  @Throttle(ACCOUNT_RATE_LIMITS.changePassword)
  @ApiOperation({
    summary:
      'Change the password. Keeps this session signed in and signs out every other one.',
  })
  @ApiBody({ type: ChangePasswordBodyDto })
  @ApiOkResponse({ type: OkResponseDto })
  @ApiBadRequestResponse({
    description:
      'WRONG_PASSWORD ("That isn\'t your current password"), SAME_PASSWORD, WEAK_PASSWORD, NO_PASSWORD (Google / Apple-only account) or VALIDATION_FAILED',
  })
  @ApiTooManyRequestsResponse({
    description: 'TOO_MANY_ATTEMPTS: 5 wrong current passwords → 15 minutes',
  })
  @ApiServiceUnavailableResponse({
    description:
      'AUTH_UNAVAILABLE: sessions could not be reached; nothing changed',
  })
  async changePassword(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(changePasswordSchema))
    body: ChangePasswordInput,
  ): Promise<{ ok: true }> {
    await this.account.changePassword(auth, body);
    return { ok: true };
  }

  @Delete()
  @HttpCode(HttpStatus.OK)
  @Throttle(ACCOUNT_RATE_LIMITS.deleteAccount)
  @ApiOperation({
    summary:
      'Permanently delete the account and everything saved with it. Confirm with the password, or (accounts without one) a fresh Google / Apple sign-in. Every session ends.',
  })
  @ApiBody({ type: DeleteAccountBodyDto })
  @ApiOkResponse({ type: OkResponseDto })
  @ApiBadRequestResponse({
    description:
      'WRONG_PASSWORD ("That isn\'t your current password"; stays signed in), CONFIRM_WITH_PROVIDER (no password: send a fresh Google / Apple sign-in), CONFIRM_WITH_PASSWORD (has a password: send it), PROVIDER_NOT_LINKED, REAUTH_FAILED (token invalid or for another Google / Apple account) or VALIDATION_FAILED',
  })
  @ApiTooManyRequestsResponse({
    description:
      'TOO_MANY_ATTEMPTS: 5 wrong passwords (here or in change password) → 15 minutes',
  })
  @ApiServiceUnavailableResponse({
    description:
      'AUTH_UNAVAILABLE (sessions or the queue could not be reached; nothing was deleted) or SIGN_IN_METHOD_UNAVAILABLE',
  })
  async deleteAccount(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(deleteAccountSchema))
    body: DeleteAccountInput | undefined,
  ): Promise<{ ok: true }> {
    await this.deletion.deleteAccount(auth.userId, body);
    return { ok: true };
  }
}
