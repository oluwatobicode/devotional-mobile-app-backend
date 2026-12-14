import { buildEmailLink, type LinkConfig } from '../mail.links';
import { greeting, layout, p, small, type RenderedEmail } from './layout';
import { linkBlocks } from './link-blocks';

export interface ResetPasswordData {
  name: string;
  /** The raw reset token (only its hash is stored). Lives 1 hour. */
  token: string;
}

export function resetPasswordEmail(
  data: ResetPasswordData,
  config?: LinkConfig,
): RenderedEmail {
  const links = buildEmailLink('reset-password', data.token, config);
  return layout('Reset your Lamba password', [
    p(greeting(data.name)),
    p(
      'We got a request to reset your Lamba password. Tap below to choose a new one.',
    ),
    ...linkBlocks('Choose a new password', links),
    small('This link works for 1 hour and can only be used once.'),
    small(
      'Didn’t ask for this? You can ignore this email. Your password won’t change.',
    ),
  ]);
}
