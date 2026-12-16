import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { StaffRole } from '../../../../generated/prisma/enums';

/** Swagger shapes for staff sign-in (documentation only; see src/types/admin.types.ts). */
export class AdminTotpBodyDto {
  @ApiProperty({ description: 'The ticket from POST /admin/auth/sign-in' })
  ticket!: string;

  @ApiProperty({ example: '492039', description: '6 digits; spaces ignored' })
  code!: string;

  @ApiPropertyOptional({
    example: 'K7QD-M2XA-PZ4N',
    description:
      'Needed while two-factor is not on yet (after a totp-setup step): the one-time code from a super admin (npm run admin:create). Any case; dashes and spaces ignored. Wrong, missing or expired → 401 TOTP_SETUP_CODE_INVALID.',
  })
  setupCode?: string;
}

export class AdminSignInStepDto {
  @ApiProperty({ enum: ['totp', 'totp-setup'] })
  step!: 'totp' | 'totp-setup';

  @ApiProperty({ description: 'Single use; send with the code' })
  ticket!: string;

  @ApiProperty({ example: 600 })
  expiresIn!: number;

  @ApiPropertyOptional({
    description: 'totp-setup only: base32 secret to type into the app',
  })
  secret?: string;

  @ApiPropertyOptional({
    description: 'totp-setup only: otpauth:// URI to show as a QR code',
  })
  otpauthUri?: string;
}

export class StaffUserDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() email!: string;
  @ApiProperty({ enum: StaffRole }) role!: StaffRole;
}

export class AdminSessionDto {
  @ApiProperty({ type: StaffUserDto }) staff!: StaffUserDto;

  @ApiProperty({
    description:
      'Staff JWT for `Authorization: Bearer …` on /v1/admin/* only, valid 12 hours; no refresh',
  })
  accessToken!: string;

  @ApiProperty({ example: 43200 }) expiresIn!: number;
  @ApiProperty({ example: '2026-12-15T22:00:00.000Z' }) expiresAt!: string;
}

export class AdminMeDto {
  @ApiProperty({ type: StaffUserDto }) staff!: StaffUserDto;
  @ApiProperty({ nullable: true, type: String }) totpEnabledAt!: string | null;
  @ApiProperty() session!: { expiresAt: string | null };
}
