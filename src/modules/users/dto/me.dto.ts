import { z } from 'zod';
import { normalizeTimeZone } from '../../../common/utils/dates';
import { emailField } from '../../auth/dto/auth.dto';
import type { Confirmation } from '../account-confirm.service';

/** Same bounds as sign-up. */
export const NAME_MAX_LENGTH = 80;
/** Campus names are short ("CCI Lekki"); this only stops abuse. */
export const CAMPUS_MAX_LENGTH = 100;

const TIMEZONE_MESSAGE =
  'We don’t recognise that time zone. Please check your phone’s settings.';

const PROVIDER_MESSAGE = 'Please confirm with Google or Apple.';

/** Google / Apple JWTs are a few KB at most (same bound as sign-in). */
const jwtField = (message: string) =>
  z.string(message).trim().min(1, message).max(8192, message).optional();

/**
 * PATCH /v1/me. Every profile field is optional, but at least one must be
 * sent. Unknown keys are dropped.
 *
 * - `name`: trimmed, 1–80 characters.
 * - `email`: trimmed, lower-cased, valid.
 * - `campus`: trimmed, up to 100; `""` or `null` clears it (the app sends
 *   `""` when the field is emptied).
 * - `timezone`: an IANA zone, stored in its canonical spelling. An unknown
 *   zone is a 400 here (sign-up quietly falls back to Africa/Lagos instead).
 *
 * Changing the email must be confirmed (the service decides which kind the
 * account needs); other fields need nothing:
 *
 * - `currentPassword`: accounts with a password;
 * - `provider: 'google'` + `idToken`, or `provider: 'apple'` +
 *   `identityToken`: a fresh sign-in, for accounts without one.
 *
 * These come out as `confirm` (a `Confirmation`), not as profile fields.
 */
export const updateMeSchema = z
  .object({
    name: z
      .string('Please add your name.')
      .trim()
      .min(1, 'Please add your name.')
      .max(NAME_MAX_LENGTH, 'That name is too long. Please use a shorter one.')
      .optional(),
    email: emailField.optional(),
    campus: z
      .string('Please choose your campus again.')
      .trim()
      .max(
        CAMPUS_MAX_LENGTH,
        'That campus name is too long. Please use a shorter one.',
      )
      .nullable()
      .optional()
      .transform((value) => (value === undefined ? undefined : value || null)),
    timezone: z
      .string(TIMEZONE_MESSAGE)
      .max(100, TIMEZONE_MESSAGE)
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return undefined;
        const zone = normalizeTimeZone(value);
        if (!zone) {
          ctx.addIssue({ code: 'custom', message: TIMEZONE_MESSAGE });
          return z.NEVER;
        }
        return zone;
      }),
    currentPassword: z
      .string('Please enter your current password.')
      .min(1, 'Please enter your current password.')
      .max(1000, "That isn't your current password")
      .optional(),
    provider: z.enum(['google', 'apple'], PROVIDER_MESSAGE).optional(),
    idToken: jwtField('Please sign in with Google again.'),
    identityToken: jwtField('Please sign in with Apple again.'),
  })
  .refine(
    (body) =>
      [body.name, body.email, body.campus, body.timezone].some(
        (v) => v !== undefined,
      ),
    { message: 'There’s nothing to save.' },
  )
  .transform((body, ctx) => {
    const { currentPassword, provider, idToken, identityToken, ...profile } =
      body;
    let confirm: Confirmation | undefined;
    if (currentPassword !== undefined) {
      confirm = { password: currentPassword };
    } else if (provider === 'google') {
      if (!idToken) {
        ctx.addIssue({
          code: 'custom',
          message: 'Please sign in with Google again.',
          path: ['idToken'],
        });
        return z.NEVER;
      }
      confirm = { provider, idToken };
    } else if (provider === 'apple') {
      if (!identityToken) {
        ctx.addIssue({
          code: 'custom',
          message: 'Please sign in with Apple again.',
          path: ['identityToken'],
        });
        return z.NEVER;
      }
      confirm = { provider, identityToken };
    }
    const result: typeof profile & { confirm?: Confirmation } = profile;
    if (confirm) result.confirm = confirm;
    return result;
  });
export type UpdateMeInput = z.infer<typeof updateMeSchema>;

/** POST /v1/me/password. Strength rules: checkPasswordStrength(). */
export const changePasswordSchema = z.object({
  currentPassword: z
    .string('Please enter your current password.')
    .min(1, 'Please enter your current password.')
    .max(1000, "That isn't your current password"),
  newPassword: z
    .string('Please enter a new password.')
    .min(1, 'Please enter a new password.')
    .max(1000, 'That password is too long. Please use a shorter one.'),
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
