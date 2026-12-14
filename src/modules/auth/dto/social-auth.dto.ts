import { z } from 'zod';

/** IANA zone from the phone. Unknown or missing → Africa/Lagos (never a 400). */
const timezoneField = z.string().max(100).optional().catch(undefined);

/** JWTs from Google / Apple are a few KB at most. */
const jwtField = (message: string) =>
  z.string(message).trim().min(1, message).max(8192, message);

/** POST /v1/auth/google */
export const googleSignInSchema = z.object({
  idToken: jwtField('Please sign in with Google again.'),
  timezone: timezoneField,
});
export type GoogleSignInInput = z.infer<typeof googleSignInSchema>;

const nameText = z.string().trim().max(80).optional().catch(undefined);

/**
 * Apple sends the name only on the first sign-in. The app may pass it as one
 * string or as Apple's `{ givenName, familyName }`; both become one string.
 * A name that is too long or malformed is ignored rather than failing sign-in.
 */
const appleNameField = z
  .union([
    z.string(),
    z.object({
      givenName: z.string().nullish(),
      familyName: z.string().nullish(),
    }),
  ])
  .nullish()
  .transform((value) => {
    if (!value) return undefined;
    const text =
      typeof value === 'string'
        ? value
        : [value.givenName, value.familyName]
            .filter((part) => part?.trim())
            .join(' ');
    return nameText.parse(text.replace(/\s+/g, ' ')) || undefined;
  })
  .catch(undefined);

/** POST /v1/auth/apple */
export const appleSignInSchema = z.object({
  identityToken: jwtField('Please sign in with Apple again.'),
  /** Sent on the first sign-in; swapped for Apple's refresh token. */
  authorizationCode: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .optional()
    .catch(undefined),
  name: appleNameField,
  timezone: timezoneField,
});
export type AppleSignInInput = z.infer<typeof appleSignInSchema>;
