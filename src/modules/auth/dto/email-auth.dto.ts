import { z } from 'zod';
import { emailField } from './auth.dto';

/** The token from an email link. Its shape is checked by looking it up. */
const linkTokenField = z
  .string('This link isn’t complete. Please open it from the email again.')
  .trim()
  .min(1, 'This link isn’t complete. Please open it from the email again.')
  .max(200, 'This link isn’t complete. Please open it from the email again.');

/** POST /v1/auth/verify-email */
export const verifyEmailSchema = z.object({ token: linkTokenField });
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;

/** POST /v1/auth/forgot-password */
export const forgotPasswordSchema = z.object({ email: emailField });
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

/** POST /v1/auth/reset-password. Strength rules: checkPasswordStrength(). */
export const resetPasswordSchema = z.object({
  token: linkTokenField,
  password: z
    .string('Please enter a new password.')
    .min(1, 'Please enter a new password.')
    .max(1000, 'That password is too long. Please use a shorter one.'),
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
