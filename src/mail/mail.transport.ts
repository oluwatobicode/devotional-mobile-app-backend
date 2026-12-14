import { Logger } from '@nestjs/common';

/** A rendered email ready to hand to a transport. */
export interface OutgoingEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SendOptions {
  /** Lets the provider drop a duplicate when a retry follows a timeout. */
  idempotencyKey?: string;
}

/** How an email leaves the server. Inject with `@Inject(MAIL_TRANSPORT)`. */
export interface MailTransport {
  send(email: OutgoingEmail, options?: SendOptions): Promise<void>;
}

export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');

export interface SentEmail extends OutgoingEmail {
  sentAt: Date;
}

/**
 * Used when there's no RESEND_API_KEY (dev) and always in tests. Logs the
 * subject and recipient only (never the body or links) and keeps the last
 * emails in memory so tests can read them, links included.
 */
export class LogTransport implements MailTransport {
  static readonly KEEP = 50;
  private readonly logger = new Logger('MailTransport');
  private readonly emails: SentEmail[] = [];

  send(email: OutgoingEmail): Promise<void> {
    this.emails.push({ ...email, sentAt: new Date() });
    if (this.emails.length > LogTransport.KEEP) this.emails.shift();
    this.logger.log(
      `Email not sent (no RESEND_API_KEY): "${email.subject}" to ${email.to}`,
    );
    return Promise.resolve();
  }

  /** Sent emails, oldest first (at most KEEP). */
  get sent(): readonly SentEmail[] {
    return this.emails;
  }

  /** The newest email to this address, if any. */
  lastTo(to: string): SentEmail | undefined {
    return [...this.emails].reverse().find((e) => e.to === to);
  }

  clear(): void {
    this.emails.length = 0;
  }

  /** Waits until an email matching `match` has been sent (for e2e tests). */
  async waitFor(
    match: (email: SentEmail) => boolean,
    timeoutMs = 5000,
  ): Promise<SentEmail> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = [...this.emails].reverse().find(match);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`No matching email within ${timeoutMs} ms`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

/** Pulls the first link starting with `prefix` out of an email's text. */
export function findLink(
  email: OutgoingEmail,
  prefix: string,
): string | undefined {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return email.text.match(new RegExp(`${escaped}\\S+`))?.[0];
}
