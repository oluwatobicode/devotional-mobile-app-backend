import { ApiProperty } from '@nestjs/swagger';
import { AppUserDto } from './auth-docs.dto';

/**
 * Swagger shapes for the email link endpoints (documentation only).
 * Validation is the Zod schemas in email-auth.dto.ts.
 */
export class VerifyEmailBodyDto {
  @ApiProperty({ description: 'The token from the verify link' })
  token!: string;
}

export class ForgotPasswordBodyDto {
  @ApiProperty({ example: 'user@example.com' })
  email!: string;
}

export class ResetPasswordBodyDto {
  @ApiProperty({ description: 'The token from the reset link' })
  token!: string;

  @ApiProperty({
    example: 'a long passphrase',
    description:
      'At least 8 characters, not a common password, not the email or name',
  })
  password!: string;
}

class VerifiedUserDto {
  @ApiProperty({ type: AppUserDto })
  user!: AppUserDto;
}

export class VerifiedUserResponseDto {
  @ApiProperty({ type: VerifiedUserDto })
  data!: VerifiedUserDto;
}

class OkDto {
  @ApiProperty({ example: true })
  ok!: true;
}

export class OkResponseDto {
  @ApiProperty({ type: OkDto })
  data!: OkDto;
}
