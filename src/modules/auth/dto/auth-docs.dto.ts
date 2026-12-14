import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * Swagger shapes for the auth endpoints (documentation only). Validation is
 * the Zod schemas in auth.dto.ts; the real types are in src/types/auth.types.ts.
 */
export class SignUpBodyDto {
  @ApiProperty({ example: 'Treasure Odetokun' })
  name!: string;

  @ApiProperty({
    example: 'user@example.com',
    description: 'Trimmed and lower-cased',
  })
  email!: string;

  @ApiProperty({
    example: 'a long passphrase',
    description:
      'At least 8 characters, not a common password, not the email or name',
  })
  password!: string;

  @ApiPropertyOptional({
    example: 'Africa/Lagos',
    description: 'IANA time zone; unknown or missing means Africa/Lagos',
  })
  timezone?: string;
}

export class SignInBodyDto {
  @ApiProperty({ example: 'user@example.com' })
  email!: string;

  @ApiProperty({ example: 'a long passphrase' })
  password!: string;
}

export class RefreshBodyDto {
  @ApiProperty({
    description: 'The refresh token from the last sign-in or refresh',
  })
  refreshToken!: string;
}

export class AppUserDto {
  @ApiProperty({ example: '0b6c3c2e-8f0e-4d4a-9a39-3f7f1e0c2b11' })
  id!: string;

  @ApiProperty({ example: 'Treasure Odetokun' })
  name!: string;

  @ApiProperty({ example: 'user@example.com' })
  email!: string;

  @ApiProperty({ example: false })
  emailVerified!: boolean;

  @ApiProperty({ example: '2026-11-02T10:00:00.000Z' })
  joinedAt!: string;

  @ApiPropertyOptional({
    example: 'CCI Lekki',
    description: 'Left out when not set',
  })
  campus?: string;
}

export class AuthResultDto {
  @ApiProperty({ type: AppUserDto })
  user!: AppUserDto;

  @ApiProperty({
    description: 'JWT for `Authorization: Bearer …`, valid 15 minutes',
  })
  accessToken!: string;

  @ApiProperty({
    description:
      'Opaque, single use: each refresh returns a new one. Reusing a spent one ends the session.',
  })
  refreshToken!: string;

  @ApiProperty({
    example: 900,
    description: 'Seconds until accessToken expires',
  })
  expiresIn!: number;
}

export class AuthResponseDto {
  @ApiProperty({ type: AuthResultDto })
  data!: AuthResultDto;
}
