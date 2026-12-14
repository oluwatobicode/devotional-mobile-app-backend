import { buildEmailLink, type LinkConfig } from '../mail.links';
import { greeting, layout, p, small, type RenderedEmail } from './layout';
import { linkBlocks } from './link-blocks';

export interface VerifyEmailData {
  name: string;
  /** The raw verify token (only its hash is stored). Lives 24 hours. */
  token: string;
}

export function verifyEmailEmail(
  data: VerifyEmailData,
  config?: LinkConfig,
): RenderedEmail {
  const links = buildEmailLink('verify-email', data.token, config);
  return layout('Confirm your email for Lamba', [
    p(greeting(data.name)),
    p(
      'Please confirm this is your email address. It helps us keep your account safe and lets you reset your password if you ever forget it.',
    ),
    ...linkBlocks('Confirm my email', links),
    small('This link works for 24 hours.'),
    small('Didn’t create a Lamba account? You can safely ignore this email.'),
  ]);
}
