import { greeting, layout, p, type RenderedEmail } from './layout';

export interface SignInMethodData {
  name: string;
  /** How this account signs in: "Google", "Apple" or "Google or Apple". */
  method: string;
}

/**
 * Sent instead of a reset link when someone asks to reset the password of an
 * account that has none (it only signs in with Google / Apple).
 */
export function signInMethodEmail(data: SignInMethodData): RenderedEmail {
  const method = data.method || 'Google or Apple';
  return layout('How you sign in to Lamba', [
    p(greeting(data.name)),
    p(
      `Someone asked to reset the password for this Lamba account. Your account doesn’t use a password: you sign in with ${method}.`,
    ),
    p(`To get back in, open Lamba and tap “Continue with ${method}”.`),
    p('If you didn’t ask for this, you can ignore this email.'),
  ]);
}
