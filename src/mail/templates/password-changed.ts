import { greeting, layout, p, type RenderedEmail } from './layout';

export interface PasswordChangedData {
  name: string;
}

export function passwordChangedEmail(data: PasswordChangedData): RenderedEmail {
  return layout('Your Lamba password was changed', [
    p(greeting(data.name)),
    p(
      'Your Lamba password was just changed, and you’ve been signed out on your other devices.',
    ),
    p('If this was you, you’re all set.'),
    p(
      'If it wasn’t, reset your password now with “Forgot password” on the sign-in screen, and reply to this email so we can help.',
    ),
  ]);
}
