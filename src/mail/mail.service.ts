import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { type Queue, UnrecoverableError } from 'bullmq';
import { Resend } from 'resend';
import { env } from '../config/env.validation';
import { MAIL_JOB_OPTIONS, MAIL_QUEUE, type MailJobData } from './mail.queue';
import {
  LogTransport,
  MAIL_TRANSPORT,
  type MailTransport,
  type OutgoingEmail,
  type SendOptions,
} from './mail.transport';
import {
  type MailTemplate,
  type MailTemplateData,
  pickTemplateData,
  renderEmail,
} from './templates';

@Injectable()
export class MailService {
  constructor(
    @InjectQueue(MAIL_QUEUE) private readonly queue: Queue<MailJobData>,
    @Inject(MAIL_TRANSPORT) private readonly transport: MailTransport,
  ) {}

  async send<K extends MailTemplate>(
    template: K,
    to: string,
    data: MailTemplateData[K],
  ): Promise<void> {
    const job = {
      template,
      to: to.trim(),
      data: pickTemplateData(template, data),
    } as MailJobData;

    await this.queue.add(template, job, {
      ...MAIL_JOB_OPTIONS,
      jobId: randomUUID(),
    });
  }

  async deliver(job: MailJobData, options?: SendOptions): Promise<void> {
    const content = renderEmail(job.template, job.data);
    await this.transport.send(
      { from: env.MAIL_FROM, to: job.to, ...content },
      options,
    );
  }
}

const PERMANENT_RESEND_ERRORS = new Set([
  'validation_error',
  'missing_required_field',
  'invalid_from_address',
  'invalid_parameter',
  'invalid_api_key',
  'restricted_api_key',
  'missing_api_key',
]);

/** Sends through Resend. */
export class ResendTransport implements MailTransport {
  private readonly client: Resend;

  constructor(apiKey: string) {
    this.client = new Resend(apiKey);
  }

  async send(email: OutgoingEmail, options?: SendOptions): Promise<void> {
    const { error } = await this.client.emails.send(
      email,
      options?.idempotencyKey
        ? { idempotencyKey: options.idempotencyKey }
        : undefined,
    );
    if (!error) return;
    const message = `Resend refused the email: ${error.name} (${error.statusCode ?? 'no status'}) ${error.message}`;

    if (PERMANENT_RESEND_ERRORS.has(error.name)) {
      throw new UnrecoverableError(message);
    }
    throw new Error(message);
  }
}

export function createMailTransport(
  config: Pick<typeof env, 'RESEND_API_KEY' | 'NODE_ENV'> = env,
): MailTransport {
  if (config.RESEND_API_KEY && config.NODE_ENV !== 'test') {
    return new ResendTransport(config.RESEND_API_KEY);
  }
  new Logger(MailService.name).log(
    'No RESEND_API_KEY (or running tests): emails are logged, not sent',
  );
  return new LogTransport();
}
