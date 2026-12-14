import { getQueueToken } from '@nestjs/bullmq';
import { INestApplicationContext, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as Sentry from '@sentry/nestjs';
import type { Job, Queue } from 'bullmq';
import Redis from 'ioredis';
import { env } from '../src/config/env.validation';
import { QueueModule } from '../src/jobs/queue.module';
import { MAIL_QUEUE } from '../src/mail/mail.queue';
import { MailService } from '../src/mail/mail.service';
import { MailProcessor, MailWorkerModule } from '../src/mail/mail.processor';
import { AppModule } from '../src/app.module';
import {
  findLink,
  LogTransport,
  MAIL_TRANSPORT,
} from '../src/mail/mail.transport';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

/**
 * The real `mail` queue on the test Redis, with the worker's processor
 * running in this process (MailWorkerModule, as WorkerModule loads it) and
 * the log transport standing in for Resend.
 */
describe('Mail (e2e)', () => {
  let app: INestApplicationContext;
  let mail: MailService;
  let queue: Queue;
  let transport: LogTransport;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [QueueModule, MailWorkerModule],
    }).compile();
    app = await moduleRef.init();
    mail = app.get(MailService);
    queue = app.get<Queue>(getQueueToken(MAIL_QUEUE));
    transport = app.get<LogTransport>(MAIL_TRANSPORT);
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    await queue?.obliterate({ force: true });
    await app?.close();
  });

  beforeEach(() => {
    transport.clear();
    (Sentry.captureException as jest.Mock).mockClear();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('uses the fake transport in tests', () => {
    expect(transport).toBeInstanceOf(LogTransport);
  });

  it('a queued email is sent by the worker and its link can be read', async () => {
    await mail.send('verify-email', 'ada@example.com', {
      name: 'Ada',
      token: 'tok-verify-1',
    });

    const email = await transport.waitFor((e) => e.to === 'ada@example.com');
    expect(email.subject).toBe('Confirm your email for Lamba');
    expect(email.from).toBe('Lamba <hello@lamba.app>');
    const link = findLink(email, 'lambapp://');
    expect(link).toBe('lambapp://verify-email?token=tok-verify-1');
    expect(new URL(link!).searchParams.get('token')).toBe('tok-verify-1');
  });

  it('completed jobs are removed at once, so no token lingers in Redis', async () => {
    await mail.send('reset-password', 'bo@example.com', {
      name: 'Bo',
      token: 'tok-reset-secret',
    });
    await transport.waitFor((e) => e.to === 'bo@example.com');
    await waitUntil(async () => (await queue.getActiveCount()) === 0);

    expect(await queue.getCompletedCount()).toBe(0);
    const jobs: Job[] = await queue.getJobs();
    expect(JSON.stringify(jobs.map((j): unknown => j.data))).not.toContain(
      'tok-reset-secret',
    );
    // Nothing else under the queue's keys holds the token either.
    const client = new Redis(env.REDIS_URL);
    try {
      const keys = await client.keys(`${queue.opts.prefix}:${MAIL_QUEUE}:*`);
      for (const key of keys) {
        const type = await client.type(key);
        const dump =
          type === 'hash'
            ? JSON.stringify(await client.hgetall(key))
            : type === 'stream'
              ? JSON.stringify(await client.xrange(key, '-', '+'))
              : type === 'string'
                ? ((await client.get(key)) ?? '')
                : '';
        expect(dump).not.toContain('tok-reset-secret');
      }
    } finally {
      client.disconnect();
    }
  });

  it('a transport failure is reported (without job data) and retried', async () => {
    const send = jest
      .spyOn(transport, 'send')
      .mockRejectedValueOnce(new Error('Resend is down'));

    await mail.send('password-changed', 'cy@example.com', { name: 'Cy' });

    // First attempt fails: reported through ReportedWorkerHost, job waits to retry.
    await waitUntil(
      () => (Sentry.captureException as jest.Mock).mock.calls.length > 0,
    );
    const [error, context] = (Sentry.captureException as jest.Mock).mock
      .calls[0] as [Error, { tags: Record<string, string> }];
    expect(error.message).toBe('Resend is down');
    expect(context.tags).toMatchObject({
      queue: MAIL_QUEUE,
      'job.name': 'password-changed',
      'job.attempt': '1',
    });
    expect(JSON.stringify(context)).not.toContain('cy@example.com');

    let delayed: Job[] = [];
    await waitUntil(async () => {
      delayed = await queue.getDelayed();
      return delayed.length === 1;
    });
    expect(delayed[0].attemptsMade).toBe(1);

    // Skip the 10 s backoff: the retry sends it.
    await delayed[0].promote();
    const email = await transport.waitFor((e) => e.to === 'cy@example.com');
    expect(email.subject).toBe('Your Lamba password was changed');
    expect(send).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});

describe('Mail in the API (e2e)', () => {
  it('the API can queue email but never processes it', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const api = await moduleRef.init();
    try {
      expect(api.get(MailService, { strict: false })).toBeInstanceOf(
        MailService,
      );
      expect(() => api.get(MailProcessor, { strict: false })).toThrow();
    } finally {
      await api.close();
    }
  });
});

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}
