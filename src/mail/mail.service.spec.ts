import { UnrecoverableError } from 'bullmq';
import { Resend } from 'resend';
import { env } from '../config/env.validation';
import { buildEmailLink } from './mail.links';
import { MAIL_JOB_OPTIONS } from './mail.queue';
import {
  createMailTransport,
  MailService,
  ResendTransport,
} from './mail.service';
import { findLink, LogTransport } from './mail.transport';

jest.mock('resend', () => ({ Resend: jest.fn() }));

describe('buildEmailLink', () => {
  it('builds the deep link only when there is no web URL', () => {
    expect(
      buildEmailLink('verify-email', 'abc', { deepLink: 'lambapp://' }),
    ).toEqual({ app: 'lambapp://verify-email?token=abc' });
  });

  it('adds the https fallback, without a double slash', () => {
    expect(
      buildEmailLink('reset-password', 'abc', {
        deepLink: 'lambapp://',
        webUrl: 'https://lamba.app//',
      }),
    ).toEqual({
      app: 'lambapp://reset-password?token=abc',
      web: 'https://lamba.app/reset-password?token=abc',
    });
  });

  it('reads APP_DEEP_LINK from the environment by default', () => {
    expect(buildEmailLink('verify-email', 't').app).toBe(
      'lambapp://verify-email?token=t',
    );
  });
});

describe('MailService', () => {
  const add = jest.fn().mockResolvedValue({ id: '1' });
  const transport = new LogTransport();
  const service = new MailService({ add } as never, transport);

  beforeEach(() => {
    add.mockClear();
    transport.clear();
    jest.spyOn(transport['logger'], 'log').mockImplementation(() => undefined);
  });

  it('queues only the template’s fields, with the mail job options', async () => {
    await service.send('reset-password', ' ada@example.com ', {
      name: 'Ada',
      token: 'tok',
      password: 'hunter2',
      prayer: 'private',
    } as never);

    expect(add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = add.mock.calls[0] as [
      string,
      unknown,
      Record<string, unknown>,
    ];
    expect(name).toBe('reset-password');
    expect(data).toEqual({
      template: 'reset-password',
      to: 'ada@example.com',
      data: { name: 'Ada', token: 'tok' },
    });
    expect(JSON.stringify(data)).not.toMatch(/hunter2|private/);
    expect(opts).toMatchObject({
      ...MAIL_JOB_OPTIONS,
      removeOnComplete: true,
    });
    expect(opts.jobId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('delivers a job through the transport with MAIL_FROM', async () => {
    await service.deliver({
      template: 'verify-email',
      to: 'ada@example.com',
      data: { name: 'Ada', token: 'tok' },
    });
    const email = transport.lastTo('ada@example.com');
    expect(email).toMatchObject({
      from: env.MAIL_FROM,
      subject: 'Confirm your email for Lamba',
    });
    expect(findLink(email!, 'lambapp://')).toBe(
      'lambapp://verify-email?token=tok',
    );
  });
});

describe('LogTransport', () => {
  it('logs subject and recipient only, and keeps the last emails', async () => {
    const transport = new LogTransport();
    const log = jest
      .spyOn(transport['logger'], 'log')
      .mockImplementation(() => undefined);
    for (let i = 0; i < LogTransport.KEEP + 5; i++) {
      await transport.send({
        from: 'f@x.io',
        to: `u${i}@x.io`,
        subject: `S${i}`,
        html: '<p>lambapp://reset-password?token=secret</p>',
        text: 'lambapp://reset-password?token=secret',
      });
    }
    expect(transport.sent).toHaveLength(LogTransport.KEEP);
    expect(transport.sent[0].to).toBe('u5@x.io');
    const logged = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('"S0" to u0@x.io');
    expect(logged).not.toContain('secret');
    await expect(
      transport.waitFor((e) => e.to === 'u54@x.io'),
    ).resolves.toMatchObject({ subject: 'S54' });
    await expect(transport.waitFor(() => false, 50)).rejects.toThrow(
      /No matching email/,
    );
  });
});

describe('ResendTransport', () => {
  const send = jest.fn();
  beforeEach(() => {
    send.mockReset();
    (Resend as unknown as jest.Mock).mockImplementation(() => ({
      emails: { send },
    }));
  });

  const email = {
    from: 'Lamba <hello@lamba.app>',
    to: 'ada@example.com',
    subject: 'Hi',
    html: '<p>Hi</p>',
    text: 'Hi',
  };

  it('sends the email with the idempotency key', async () => {
    send.mockResolvedValue({ data: { id: 'e1' }, error: null });
    await new ResendTransport('re_key').send(email, {
      idempotencyKey: 'mail-1',
    });
    expect(Resend).toHaveBeenCalledWith('re_key');
    expect(send).toHaveBeenCalledWith(email, { idempotencyKey: 'mail-1' });
  });

  it('throws a retryable error for rate limits and outages', async () => {
    send.mockResolvedValue({
      data: null,
      error: { name: 'rate_limit_exceeded', statusCode: 429, message: 'slow' },
    });
    const err: unknown = await new ResendTransport('k')
      .send(email)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect((err as Error).message).toMatch(/rate_limit_exceeded \(429\)/);
  });

  it('does not retry an error that would fail again', async () => {
    send.mockResolvedValue({
      data: null,
      error: { name: 'validation_error', statusCode: 422, message: 'bad to' },
    });
    await expect(new ResendTransport('k').send(email)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });
});

describe('createMailTransport', () => {
  beforeEach(() => {
    (Resend as unknown as jest.Mock).mockImplementation(() => ({
      emails: { send: jest.fn() },
    }));
  });

  it('uses Resend only when a key is set outside tests', () => {
    expect(
      createMailTransport({ RESEND_API_KEY: 're_x', NODE_ENV: 'production' }),
    ).toBeInstanceOf(ResendTransport);
    expect(
      createMailTransport({
        RESEND_API_KEY: undefined,
        NODE_ENV: 'development',
      }),
    ).toBeInstanceOf(LogTransport);
    // Never the real API from tests, even if .env has a key.
    expect(
      createMailTransport({ RESEND_API_KEY: 're_x', NODE_ENV: 'test' }),
    ).toBeInstanceOf(LogTransport);
  });
});
