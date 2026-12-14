import type { LinkConfig } from '../mail.links';
import { escapeHtml, maskEmail } from './layout';
import {
  type MailTemplate,
  type MailTemplateData,
  pickTemplateData,
  renderEmail,
  TEMPLATE_FIELDS,
} from './index';

const APP_ONLY: LinkConfig = { deepLink: 'lambapp://' };
const WITH_WEB: LinkConfig = {
  deepLink: 'lambapp://',
  webUrl: 'https://lamba.app/',
};
const TOKEN = 'tok_AbC-123_xyz';

const SAMPLES: { [K in MailTemplate]: MailTemplateData[K] } = {
  welcome: { name: 'Ada' },
  'verify-email': { name: 'Ada', token: TOKEN },
  'reset-password': { name: 'Ada', token: TOKEN },
  'password-changed': { name: 'Ada' },
  'email-changed': { name: 'Ada', newEmail: 'treasure@gmail.com' },
  'account-deleted': { name: 'Ada' },
  'sign-in-method': { name: 'Ada', method: 'Apple' },
};
const TEMPLATES = Object.keys(SAMPLES) as MailTemplate[];

function render<K extends MailTemplate>(
  template: K,
  data: MailTemplateData[K],
  config: LinkConfig = APP_ONLY,
) {
  return renderEmail(template, data, config);
}

describe('email templates', () => {
  it.each(TEMPLATES)('%s renders a subject, html and text', (template) => {
    const email = render(template, SAMPLES[template]);
    expect(email.subject).toMatch(/Lamba/);
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).toMatch(/^<!doctype html>/);
    expect(email.html).toContain('Hi Ada,');
    expect(email.text).toContain('Hi Ada,');
    expect(email.text).toContain('Lamb and the Lamba team');
    // Inline styles only: no stylesheets, scripts or remote images.
    expect(email.html).not.toMatch(/<link|<style|<script|<img/i);
  });

  it('verify-email links to the verify screen and says 24 hours', () => {
    const email = render('verify-email', SAMPLES['verify-email']);
    const link = `lambapp://verify-email?token=${TOKEN}`;
    expect(email.subject).toBe('Confirm your email for Lamba');
    expect(email.html).toContain(`href="${link}"`);
    expect(email.text).toContain(link);
    expect(email.text).toContain('24 hours');
    expect(email.html).toContain('24 hours');
    expect(email.text).not.toContain('https://');
  });

  it('reset-password links to the reset screen and says 1 hour', () => {
    const email = render('reset-password', SAMPLES['reset-password']);
    const link = `lambapp://reset-password?token=${TOKEN}`;
    expect(email.subject).toBe('Reset your Lamba password');
    expect(email.html).toContain(`href="${link}"`);
    expect(email.text).toContain(link);
    expect(email.text).toContain('1 hour');
    expect(email.html).toContain('1 hour');
  });

  it.each(['verify-email', 'reset-password'] as const)(
    '%s uses the https fallback as the button when APP_WEB_URL is set',
    (template) => {
      const email = render(template, SAMPLES[template], WITH_WEB);
      const web = `https://lamba.app/${template}?token=${TOKEN}`;
      const app = `lambapp://${template}?token=${TOKEN}`;
      // Button first, then the copyable links; trailing slash dropped.
      const hrefs = [...email.html.matchAll(/href="([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(hrefs).toEqual([web, web, app]);
      expect(email.text).toContain(web);
      expect(email.text).toContain(app);
    },
  );

  it('sign-in-method names the provider and falls back when it is empty', () => {
    const apple = render('sign-in-method', { name: 'Ada', method: 'Apple' });
    expect(apple.text).toContain('you sign in with Apple');
    expect(apple.text).toContain('Continue with Apple');
    const unknown = render('sign-in-method', { name: 'Ada', method: '' });
    expect(unknown.text).toContain('you sign in with Google or Apple');
  });

  it('templates without a token have no links', () => {
    for (const template of TEMPLATES) {
      if (template === 'verify-email' || template === 'reset-password') {
        continue;
      }
      const email = render(template, SAMPLES[template], WITH_WEB);
      expect(email.html).not.toContain('href=');
      expect(email.text).not.toMatch(/lambapp:|https:/);
    }
  });

  it('escapes every interpolated value in the HTML', () => {
    const name = '<b>Ada</b> & "Bo" \'x\'';
    for (const template of TEMPLATES) {
      const email = render(template, {
        ...SAMPLES[template],
        name,
      });
      expect(email.html).not.toContain('<b>Ada</b>');
      expect(email.html).toContain(escapeHtml(name));
      // Plain text keeps the name as typed.
      expect(email.text).toContain(name);
    }
    const changed = render('email-changed', {
      name: 'Ada',
      newEmail: '<script>x</script>@evil.com',
    });
    expect(changed.html).not.toContain('<script>');
  });

  it('a token with odd characters is URL-encoded in the link', () => {
    const email = render('verify-email', { name: 'A', token: 'a b&"<' });
    expect(email.text).toContain('lambapp://verify-email?token=a%20b%26%22%3C');
    expect(email.html).not.toContain('"<');
  });

  it('a missing name falls back to "Hi there,"', () => {
    const email = render('welcome', { name: '' });
    expect(email.text).toContain('Hi there,');
  });

  it('email-changed shows the new address only partly', () => {
    const email = render('email-changed', SAMPLES['email-changed']);
    expect(email.text).toContain('tr•••@gmail.com');
    expect(email.html).toContain('tr•••@gmail.com');
    expect(email.text).not.toContain('treasure@gmail.com');
    expect(email.html).not.toContain('treasure');
  });

  it('masks short and odd addresses', () => {
    expect(maskEmail('ab@x.io')).toBe('a•••@x.io');
    expect(maskEmail('a@x.io')).toBe('a•••@x.io');
    expect(maskEmail('treasure@gmail.com')).toBe('tr•••@gmail.com');
    expect(maskEmail('not-an-email')).toBe('•••');
  });

  it('nothing passed in beyond the template’s fields reaches the email', () => {
    const secrets = {
      password: 'hunter2-secret',
      prayer: 'PRIVATE prayer text',
      notes: 'PRIVATE note',
    };
    for (const template of TEMPLATES) {
      const email = render(template, {
        ...SAMPLES[template],
        ...secrets,
      });
      const all = `${email.subject}\n${email.html}\n${email.text}`;
      for (const value of Object.values(secrets)) {
        expect(all).not.toContain(value);
      }
    }
  });

  it('pickTemplateData keeps only the template’s fields', () => {
    const picked = pickTemplateData('verify-email', {
      name: 'Ada',
      token: TOKEN,
      password: 'secret',
      email: 'ada@example.com',
    } as never);
    expect(picked).toEqual({ name: 'Ada', token: TOKEN });
    for (const template of TEMPLATES) {
      expect(
        Object.keys(pickTemplateData(template, SAMPLES[template])),
      ).toEqual(TEMPLATE_FIELDS[template]);
    }
  });

  it('refuses an unknown template', () => {
    expect(() => renderEmail('nope' as MailTemplate, {} as never)).toThrow(
      /Unknown email template/,
    );
  });
});
