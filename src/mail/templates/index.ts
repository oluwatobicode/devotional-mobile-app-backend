import type { LinkConfig } from '../mail.links';
import {
  accountDeletedEmail,
  type AccountDeletedData,
} from './account-deleted';
import { emailChangedEmail, type EmailChangedData } from './email-changed';
import type { RenderedEmail } from './layout';
import {
  passwordChangedEmail,
  type PasswordChangedData,
} from './password-changed';
import { resetPasswordEmail, type ResetPasswordData } from './reset-password';
import { signInMethodEmail, type SignInMethodData } from './sign-in-method';
import { verifyEmailEmail, type VerifyEmailData } from './verify-email';
import { welcomeEmail, type WelcomeData } from './welcome';

export type { RenderedEmail } from './layout';

/** What each template needs. Nothing else is ever put in a mail job. */
export interface MailTemplateData {
  welcome: WelcomeData;
  'verify-email': VerifyEmailData;
  'reset-password': ResetPasswordData;
  'password-changed': PasswordChangedData;
  'email-changed': EmailChangedData;
  'account-deleted': AccountDeletedData;
  'sign-in-method': SignInMethodData;
}

export type MailTemplate = keyof MailTemplateData;

/**
 * The fields each template reads. MailService copies only these into the
 * job, so a caller passing a whole user object can't leak anything else.
 */
export const TEMPLATE_FIELDS: {
  [K in MailTemplate]: ReadonlyArray<keyof MailTemplateData[K]>;
} = {
  welcome: ['name'],
  'verify-email': ['name', 'token'],
  'reset-password': ['name', 'token'],
  'password-changed': ['name'],
  'email-changed': ['name', 'newEmail'],
  'account-deleted': ['name'],
  'sign-in-method': ['name', 'method'],
};

const RENDERERS: {
  [K in MailTemplate]: (
    data: MailTemplateData[K],
    config?: LinkConfig,
  ) => RenderedEmail;
} = {
  welcome: welcomeEmail,
  'verify-email': verifyEmailEmail,
  'reset-password': resetPasswordEmail,
  'password-changed': passwordChangedEmail,
  'email-changed': emailChangedEmail,
  'account-deleted': accountDeletedEmail,
  'sign-in-method': signInMethodEmail,
};

export function isMailTemplate(name: string): name is MailTemplate {
  return Object.hasOwn(RENDERERS, name);
}

export function renderEmail<K extends MailTemplate>(
  template: K,
  data: MailTemplateData[K],
  config?: LinkConfig,
): RenderedEmail {
  if (!isMailTemplate(template)) {
    throw new Error(`Unknown email template "${String(template)}"`);
  }
  return RENDERERS[template](data, config);
}

/** Copies only the fields the template uses, as strings. */
export function pickTemplateData<K extends MailTemplate>(
  template: K,
  data: MailTemplateData[K],
): MailTemplateData[K] {
  const picked: Record<string, string> = {};
  for (const field of TEMPLATE_FIELDS[template]) {
    const value = (data as unknown as Record<string, unknown>)[field as string];
    picked[field as string] = typeof value === 'string' ? value : '';
  }
  return picked as unknown as MailTemplateData[K];
}
