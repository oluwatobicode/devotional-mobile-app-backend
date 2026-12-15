import { Injectable, Logger } from '@nestjs/common';
import { env } from '../../config/env.validation';

/**
 * The only file that talks to Expo's push service (docs/backend.md §9). Everything else uses
 * `PushProvider`; tests swap in a fake. Plain `fetch`, no SDK.
 *
 * - Sends in chunks of 100 messages (Expo's limit per request), one request at a time.
 * - Reads receipts in chunks of 300 ids.
 * - `EXPO_ACCESS_TOKEN` is optional: sent as a bearer token when set (needed only if the
 *   Expo project turns on "enhanced push security").
 * - Never logs a message's text or a whole token: counts, HTTP statuses and Expo's error
 *   codes only (`maskToken` when a token must be named).
 */

/** One push to one device. */
export interface PushMessage {
  to: string;
  title: string;
  body: string;
  /** The app's Android channel: `circles` or `reminders`. */
  channelId: string;
  data: object;
}

/** Expo's answer for one message, in the order sent. */
export type PushTicket =
  | { status: 'ok'; id: string }
  | {
      status: 'error';
      /** Expo's code (`DeviceNotRegistered`, `MessageRateExceeded`, …) or ours (`HTTP_503`, `NETWORK`). */
      error: string;
      /** Worth trying again later (network, 5xx, 429, rate exceeded). */
      retryable: boolean;
    };

/** A receipt: did Apple / Google take the push. */
export type PushReceipt = { status: 'ok' } | { status: 'error'; error: string };

export abstract class PushProvider {
  /** One ticket per message, same order. Never throws for a send failure: those are tickets. */
  abstract send(messages: PushMessage[]): Promise<PushTicket[]>;
  /** Receipts by ticket id. An id missing from the map isn't ready yet (or has expired). */
  abstract getReceipts(ticketIds: string[]): Promise<Map<string, PushReceipt>>;
}

export const EXPO_SEND_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
/** Expo's limit per send request. */
export const EXPO_SEND_CHUNK = 100;
/** Receipt ids per request (what Expo's own SDK uses). */
export const EXPO_RECEIPTS_CHUNK = 300;
const REQUEST_TIMEOUT_MS = 15_000;

/** Ticket errors worth retrying; everything else (DeviceNotRegistered, MessageTooBig, …) is final. */
const RETRYABLE_TICKET_ERRORS = new Set(['MessageRateExceeded']);

/** `ExponentPushToken[abcd…]`: enough to tell tokens apart in a log, never the whole one. */
export function maskToken(token: string): string {
  const open = token.indexOf('[');
  if (open < 0) return `${token.slice(0, 4)}…`;
  return `${token.slice(0, open + 1)}${token.slice(open + 1, open + 5)}…]`;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

interface ExpoTicket {
  status?: string;
  id?: string;
  details?: { error?: string };
}
interface ExpoReceipt {
  status?: string;
  details?: { error?: string };
}

@Injectable()
export class ExpoPushProvider extends PushProvider {
  private readonly logger = new Logger(ExpoPushProvider.name);

  /** Replaced in unit tests. */
  fetchFn: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args);

  async send(messages: PushMessage[]): Promise<PushTicket[]> {
    const tickets: PushTicket[] = [];
    for (const part of chunk(messages, EXPO_SEND_CHUNK)) {
      tickets.push(...(await this.sendChunk(part)));
    }
    return tickets;
  }

  async getReceipts(ticketIds: string[]): Promise<Map<string, PushReceipt>> {
    const receipts = new Map<string, PushReceipt>();
    for (const ids of chunk(ticketIds, EXPO_RECEIPTS_CHUNK)) {
      const res = await this.post(EXPO_RECEIPTS_URL, { ids });
      if (!res.ok) {
        throw new Error(`Expo receipts answered HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        data?: Record<string, ExpoReceipt>;
      };
      for (const [id, receipt] of Object.entries(body.data ?? {})) {
        receipts.set(
          id,
          receipt.status === 'ok'
            ? { status: 'ok' }
            : {
                status: 'error',
                error: receipt.details?.error ?? 'Unknown',
              },
        );
      }
    }
    return receipts;
  }

  private async sendChunk(messages: PushMessage[]): Promise<PushTicket[]> {
    const failAll = (error: string, retryable: boolean): PushTicket[] =>
      messages.map(() => ({ status: 'error', error, retryable }));

    let res: Response;
    try {
      res = await this.post(EXPO_SEND_URL, messages);
    } catch (err) {
      // Only the error's class: never the request (it holds tokens and text).
      this.logger.warn(
        `Expo push request failed (${messages.length} messages): ${(err as Error).name}`,
      );
      return failAll('NETWORK', true);
    }
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      this.logger.warn(
        `Expo push answered HTTP ${res.status} (${messages.length} messages)`,
      );
      return failAll(`HTTP_${res.status}`, retryable);
    }

    const body = (await res.json().catch(() => ({}))) as {
      data?: ExpoTicket[];
    };
    const data = Array.isArray(body.data) ? body.data : [];
    if (data.length !== messages.length) {
      this.logger.warn(
        `Expo push answered ${data.length} tickets for ${messages.length} messages`,
      );
    }
    return messages.map((_, i): PushTicket => {
      const ticket = data[i];
      if (ticket?.status === 'ok' && ticket.id) {
        return { status: 'ok', id: ticket.id };
      }
      const error = ticket?.details?.error ?? (ticket ? 'Unknown' : 'NoTicket');
      return {
        status: 'error',
        error,
        retryable: !ticket || RETRYABLE_TICKET_ERRORS.has(error),
      };
    });
  }

  private post(url: string, body: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'Content-Type': 'application/json',
    };
    if (env.EXPO_ACCESS_TOKEN) {
      headers.Authorization = `Bearer ${env.EXPO_ACCESS_TOKEN}`;
    }
    return this.fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}
