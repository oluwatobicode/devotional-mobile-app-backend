import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AppUserDto } from '../../auth/dto/auth-docs.dto';

/**
 * Swagger shapes for /me (documentation only). Validation is the Zod
 * schemas in me.dto.ts; the real types are in src/types/auth.types.ts.
 */
class MeDto {
  @ApiProperty({ type: AppUserDto })
  user!: AppUserDto;

  @ApiProperty({
    example: ['password', 'google'],
    enum: ['password', 'google', 'apple'],
    isArray: true,
    description:
      'How this account can sign in. Without "password", hide Change password.',
  })
  signInMethods!: ('password' | 'google' | 'apple')[];
}

export class MeResponseDto {
  @ApiProperty({ type: MeDto })
  data!: MeDto;
}

class UserOnlyDto {
  @ApiProperty({ type: AppUserDto })
  user!: AppUserDto;
}

export class UserResponseDto {
  @ApiProperty({ type: UserOnlyDto })
  data!: UserOnlyDto;
}

export class UpdateMeBodyDto {
  @ApiPropertyOptional({
    example: 'Treasure Odetokun',
    description: 'Trimmed, 1–80 characters',
  })
  name?: string;

  @ApiPropertyOptional({
    example: 'user@example.com',
    description:
      'Trimmed and lower-cased. A different address needs confirming (currentPassword, or provider + token). The new address must then be verified: emailVerified becomes false and a verify link goes to it; the old address is told.',
  })
  email?: string;

  @ApiPropertyOptional({
    example: 'CCI Lekki',
    nullable: true,
    description: 'Up to 100 characters; "" or null clears it',
  })
  campus?: string | null;

  @ApiPropertyOptional({
    example: 'Africa/Lagos',
    description: 'IANA time zone; an unknown one is a 400',
  })
  timezone?: string;

  @ApiPropertyOptional({
    example: 'quiet morning bread 7',
    description:
      'Only when changing the email of an account with a password: the current password',
  })
  currentPassword?: string;

  @ApiPropertyOptional({
    enum: ['google', 'apple'],
    description:
      'Only when changing the email of an account without a password: the provider of a fresh sign-in with an identity already linked to this account',
  })
  provider?: 'google' | 'apple';

  @ApiPropertyOptional({
    description: 'With provider "google": a new ID token',
  })
  idToken?: string;

  @ApiPropertyOptional({
    description: 'With provider "apple": a new identity token',
  })
  identityToken?: string;
}

export class ChangePasswordBodyDto {
  @ApiProperty({ example: 'quiet morning bread 7' })
  currentPassword!: string;

  @ApiProperty({
    example: 'evening psalms by lamplight 3',
    description:
      'At least 8 characters, not a common password, not the email or name, not the current one',
  })
  newPassword!: string;
}

export class DeleteAccountBodyDto {
  @ApiPropertyOptional({
    example: 'quiet morning bread 7',
    description: 'Accounts with a password: the current password',
  })
  password?: string;

  @ApiPropertyOptional({
    enum: ['google', 'apple'],
    description:
      'Accounts without a password: the provider of a fresh sign-in with an identity already linked to this account',
  })
  provider?: 'google' | 'apple';

  @ApiPropertyOptional({
    description: 'With provider "google": a new ID token',
  })
  idToken?: string;

  @ApiPropertyOptional({
    description: 'With provider "apple": a new identity token',
  })
  identityToken?: string;
}
