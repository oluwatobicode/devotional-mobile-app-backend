import { z } from 'zod';

export { signInSchema as adminSignInSchema } from '../../../auth/dto/auth.dto';
export type { SignInInput as AdminSignInInput } from '../../../auth/dto/auth.dto';

/** POST /v1/admin/auth/totp */
export const adminTotpSchema = z.object({
  ticket: z
    .string('Please sign in again.')
    .min(1, 'Please sign in again.')
    .max(200, 'Please sign in again.'),
  /** Spaces are allowed ("123 456", as some apps show it). */
  code: z
    .string('Please enter the 6-digit code from your authenticator app.')
    .transform((v) => v.replace(/\s/g, ''))
    .pipe(
      z
        .string()
        .regex(
          /^\d{6}$/,
          'Please enter the 6-digit code from your authenticator app.',
        ),
    ),
  /**
   * The one-time setup code from a super admin (`npm run admin:create`): needed only while
   * two-factor isn't on yet (the `totp-setup` step); ignored after.
   */
  setupCode: z.string().max(40).optional(),
});
export type AdminTotpInput = z.infer<typeof adminTotpSchema>;
