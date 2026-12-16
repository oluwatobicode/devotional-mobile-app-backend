import { greeting, layout, p, type RenderedEmail } from './layout';

export interface SignInMethodData {
  name: string;
  // How this account signs in: "Google", "Apple" or "Google or Apple".
  method: string;
}

// sent instead of a reset link when the account has no password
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
