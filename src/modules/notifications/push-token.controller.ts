import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import {
  registerPushTokenSchema,
  RegisterPushTokenBodyDto,
  removePushTokenSchema,
  RemovePushTokenBodyDto,
  type RegisterPushTokenInput,
  type RemovePushTokenInput,
} from './dto/push-token.dto';
import { PushTokenService } from './push-token.service';

/**
 * Per user. The app registers on every start and on token change, and
 * removes at sign-out: a few a day. 30 an hour leaves room for a flaky
 * connection retrying.
 */
export const PUSH_TOKEN_RATE_LIMITS = {
  register: { default: { limit: 30, ttl: 60 * 60_000 } },
  remove: { default: { limit: 30, ttl: 60 * 60_000 } },
} as const;

@ApiTags('me')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@Controller('me/push-token')
export class PushTokenController {
  constructor(private readonly tokens: PushTokenService) {}

  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(PUSH_TOKEN_RATE_LIMITS.register)
  @ApiOperation({
    summary:
      'Register this phone’s Expo push token (on start-up once notifications are allowed, and when it changes). Replaces the token this session sent before; a token used by another account moves to this one.',
  })
  @ApiBody({ type: RegisterPushTokenBodyDto })
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  async register(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(registerPushTokenSchema))
    body: RegisterPushTokenInput,
  ): Promise<void> {
    await this.tokens.register(auth, body.token, body.platform);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(PUSH_TOKEN_RATE_LIMITS.remove)
  @ApiOperation({
    summary:
      'Stop pushes to a phone: `{ token }`, or no body for the token this session registered. Safe to repeat.',
  })
  @ApiBody({ type: RemovePushTokenBodyDto, required: false })
  @ApiNoContentResponse()
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  @ApiTooManyRequestsResponse({ description: 'RATE_LIMITED' })
  async remove(
    @CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(removePushTokenSchema))
    token: RemovePushTokenInput,
  ): Promise<void> {
    await this.tokens.remove(auth, token);
  }
}
