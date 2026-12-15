import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import { Platform } from '../../../generated/prisma/client';

/**
 * An Expo push token as `getExpoPushTokenAsync()` returns it:
 * `ExponentPushToken[…]` (or the newer `ExpoPushToken[…]`). The part in
 * brackets is URL-safe; 200 characters is far more than Expo uses.
 */
export const EXPO_PUSH_TOKEN_PATTERN =
  /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{1,200}\]$/;

const TOKEN_MESSAGE = 'That isn’t a valid push token.';

const tokenField = z
  .string(TOKEN_MESSAGE)
  .trim()
  .regex(EXPO_PUSH_TOKEN_PATTERN, TOKEN_MESSAGE);

/** The app's `Platform.OS` values, stored as the Prisma enum. */
const PLATFORMS = { ios: Platform.IOS, android: Platform.ANDROID } as const;

/** POST /v1/me/push-token. Unknown keys are dropped. */
export const registerPushTokenSchema = z.object({
  token: tokenField,
  platform: z
    .enum(['ios', 'android'], 'Please send the platform: ios or android.')
    .transform((p) => PLATFORMS[p]),
});
export type RegisterPushTokenInput = z.infer<typeof registerPushTokenSchema>;

/**
 * DELETE /v1/me/push-token. `{ token }` removes that token; no body (or no
 * `token`) removes the one this session registered.
 */
export const removePushTokenSchema = z
  .object({ token: tokenField.optional() })
  .nullish()
  .transform((body) => body?.token);
export type RemovePushTokenInput = z.infer<typeof removePushTokenSchema>;

// ─── Swagger shapes (documentation only) ──

export class RegisterPushTokenBodyDto {
  @ApiProperty({
    example: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
    description:
      'From getExpoPushTokenAsync(): ExponentPushToken[…] or ExpoPushToken[…]',
  })
  token!: string;

  @ApiProperty({ enum: ['ios', 'android'], example: 'ios' })
  platform!: 'ios' | 'android';
}

export class RemovePushTokenBodyDto {
  @ApiPropertyOptional({
    example: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
    description: 'Leave out to remove the token this session registered',
  })
  token?: string;
}
