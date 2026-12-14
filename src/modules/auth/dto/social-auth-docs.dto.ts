import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Swagger shapes for Google / Apple sign-in (documentation only). Validation
 * is the Zod schemas in social-auth.dto.ts.
 */
export class GoogleSignInBodyDto {
  @ApiProperty({
    description:
      'Google ID token from the app’s Google sign-in (audience: one of GOOGLE_CLIENT_IDS)',
  })
  idToken!: string;

  @ApiPropertyOptional({
    example: 'Africa/Lagos',
    description:
      'IANA time zone, used only when a new account is made; unknown or missing means Africa/Lagos',
  })
  timezone?: string;
}

export class AppleSignInBodyDto {
  @ApiProperty({
    description:
      'Identity token from Sign in with Apple (audience: the bundle id)',
  })
  identityToken!: string;

  @ApiPropertyOptional({
    description:
      'Authorization code (first sign-in). Swapped for Apple’s refresh token, stored encrypted so the link can be revoked when the account is deleted.',
  })
  authorizationCode?: string;

  @ApiPropertyOptional({
    example: 'Treasure Odetokun',
    description:
      'Apple sends the name only on the first sign-in. A string, or `{ givenName, familyName }`. Saved for new accounts only; never overwrites a name.',
  })
  name?: string;

  @ApiPropertyOptional({
    example: 'Africa/Lagos',
    description:
      'IANA time zone, used only when a new account is made; unknown or missing means Africa/Lagos',
  })
  timezone?: string;
}
