import { z } from 'zod';

/** Emails are trimmed and lower-cased before anything else sees them. */
export const emailField = z
  .string('Please enter your email address.')
  .trim()
  .toLowerCase()
  .min(1, 'Please enter your email address.')
  .max(254, 'That email address is too long.')
  .pipe(z.email('Please enter a valid email address.'));

/** Only a size bound here: strength rules (sign-up) live in checkPasswordStrength(). */
const passwordField = z
  .string('Please enter your password.')
  .min(1, 'Please enter your password.')
  .max(1000, 'That password is too long. Please use a shorter one.');

/** POST /v1/auth/sign-up */
export const signUpSchema = z.object({
  name: z
    .string('Please add your name.')
    .trim()
    .min(1, 'Please add your name.')
    .max(80, 'That name is too long. Please use a shorter one.'),
  email: emailField,
  password: passwordField,
  /** IANA zone from the phone. Unknown or missing → Africa/Lagos (never a 400). */
  timezone: z.string().max(100).optional().catch(undefined),
});
export type SignUpInput = z.infer<typeof signUpSchema>;

/** POST /v1/auth/sign-in */
export const signInSchema = z.object({
  email: emailField,
  password: passwordField,
});
export type SignInInput = z.infer<typeof signInSchema>;

/** POST /v1/auth/refresh */
export const refreshSchema = z.object({
  refreshToken: z
    .string('Please sign in again.')
    .min(1, 'Please sign in again.')
    .max(200, 'Please sign in again.'),
});
export type RefreshInput = z.infer<typeof refreshSchema>;
