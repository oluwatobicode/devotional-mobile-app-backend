import { greeting, layout, maskEmail, p, type RenderedEmail } from './layout';

export interface EmailChangedData {
  name: string;
  /** The new address. Shown partly masked (this goes to the old address). */
  newEmail: string;
}

/** Sent to the OLD address after the account's email changes. */
export function emailChangedEmail(data: EmailChangedData): RenderedEmail {
  return layout('Your Lamba email was changed', [
    p(greeting(data.name)),
    p(
      `The email address on your Lamba account was changed to ${maskEmail(data.newEmail)}. We’ll send account emails there from now on.`,
    ),
    p('If this was you, there’s nothing else to do.'),
    p(
      'If it wasn’t, reply to this email right away and we’ll help you get your account back.',
    ),
  ]);
}
