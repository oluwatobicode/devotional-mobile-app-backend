import { z } from 'zod';

const WRONG_PASSWORD = "That isn't your current password";

// JWTs from Google / Apple are a few KB at most (same bounds as sign-in).
const jwtField = (message: string) =>
  z.string(message).trim().min(1, message).max(8192, message);

const passwordConfirmSchema = z.object({
  password: z
    .string('Please enter your password.')
    .min(1, 'Please enter your password.')
    .max(1000, WRONG_PASSWORD),
});

const providerConfirmSchema = z.discriminatedUnion(
  'provider',
  [
    z.object({
      provider: z.literal('google'),
      idToken: jwtField('Please sign in with Google again.'),
    }),
    z.object({
      provider: z.literal('apple'),
      identityToken: jwtField('Please sign in with Apple again.'),
    }),
  ],
  { error: 'Please confirm with Google or Apple.' },
);

export type DeleteAccountInput =
  z.infer<typeof passwordConfirmSchema> | z.infer<typeof providerConfirmSchema>;

// delete confirm: password, or a fresh google / apple sign-in
export const deleteAccountSchema = z
  .unknown()
  .transform((body, ctx): DeleteAccountInput | undefined => {
    if (body === undefined || body === null) return undefined;
    // A list or a scalar isn't a confirmation at all: VALIDATION_FAILED.
    const isObject = typeof body === 'object' && !Array.isArray(body);
    if (isObject && !('provider' in body) && !('password' in body)) {
      return undefined;
    }
    const schema =
      isObject && 'provider' in body
        ? providerConfirmSchema
        : passwordConfirmSchema;
    const result = schema.safeParse(body ?? {});
    if (result.success) return result.data;
    for (const issue of result.error.issues) {
      ctx.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    }
    return z.NEVER;
  });
