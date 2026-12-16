import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from './expo-push.provider';
import { isNotificationKind, NOTIFICATION_KINDS } from './notification-kinds';
import type { PushPayload } from './notifications.service';
import { type MemberSwitches, skipReason } from './push-switches';

// Tries per push, the first included; after the last failure the row is `FAILED`.
export const PUSH_MAX_ATTEMPTS = 5;
// Wait before try n + 1: 30 s, 1 min, 2 min, 4 min.
export const pushRetryDelayMs = (attemptsMade: number): number =>
  30_000 * 2 ** Math.max(0, attemptsMade - 1);
// Rows taken per round, and rounds per tick (so one tick sends at most 2,000).
export const PUSH_CLAIM_BATCH = 100;
export const PUSH_MAX_ROUNDS = 20;
// A row still `SENDING` this long after its claim was dropped by a dead worker: take it back.
export const PUSH_CLAIM_TIMEOUT_MS = 2 * 60_000;
// Expo's receipts are ready about 15 minutes after a send and kept for a day.
export const RECEIPT_DELAY_MS = 15 * 60_000;
export const RECEIPT_GIVE_UP_MS = 24 * 3600_000;
// Sent rows whose receipts are read per run.
export const RECEIPT_BATCH = 1000;

export interface SendResult {
  sent: number;
  skipped: number;
  failed: number;
  retrying: number;
}
export interface ReceiptResult {
  checked: number;
  removedTokens: number;
}

interface ClaimedRow {
  id: string;
  userId: string;
  kind: string;
  circleId: string | null;
  channelId: string;
  payload: PushPayload;
  attempts: number;
}

// Stored on a sent row until its receipts are read.
interface StoredTicket {
  id: string;
  token: string;
}

// push outbox sender: claims rows SKIP LOCKED, checks switches at send time
// A token Expo called `DeviceNotRegistered`: who the push went to, and when it was sent.
interface DeadToken {
  token: string;
  userId: string;
  sentAt: Date;
}

@Injectable()
export class PushSenderService {
  private readonly logger = new Logger(PushSenderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: PushProvider,
  ) {}

  // Sends every due row (up to PUSH_MAX_ROUNDS × PUSH_CLAIM_BATCH per call).
  async sendDue(now: Date = new Date()): Promise<SendResult> {
    const total: SendResult = { sent: 0, skipped: 0, failed: 0, retrying: 0 };
    for (let round = 0; round < PUSH_MAX_ROUNDS; round++) {
      const rows = await this.claim(now);
      if (!rows.length) break;
      const result = await this.sendRows(rows, now);
      for (const k of Object.keys(total) as (keyof SendResult)[]) {
        total[k] += result[k];
      }
      if (rows.length < PUSH_CLAIM_BATCH) break;
    }
    if (total.sent + total.skipped + total.failed + total.retrying > 0) {
      this.logger.log(
        `Push: sent=${total.sent} skipped=${total.skipped} failed=${total.failed} retrying=${total.retrying}`,
      );
    }
    return total;
  }

  // read expo receipts and delete dead tokens unless registered again
  async checkReceipts(now: Date = new Date()): Promise<ReceiptResult> {
    const rows = await this.prisma.pushOutbox.findMany({
      where: {
        status: 'SENT',
        receiptsCheckedAt: null,
        sentAt: { lte: new Date(now.getTime() - RECEIPT_DELAY_MS) },
      },
      orderBy: { sentAt: 'asc' },
      take: RECEIPT_BATCH,
      select: { id: true, userId: true, tickets: true, sentAt: true },
    });
    if (!rows.length) return { checked: 0, removedTokens: 0 };

    const ticketsOf = (tickets: Prisma.JsonValue) =>
      Array.isArray(tickets) ? (tickets as unknown as StoredTicket[]) : [];
    const ids = rows.flatMap((r) => ticketsOf(r.tickets).map((t) => t.id));
    const receipts = ids.length
      ? await this.provider.getReceipts(ids)
      : new Map<string, PushReceipt>();

    const deadTokens: DeadToken[] = [];
    const done: string[] = [];
    let errors = 0;
    for (const row of rows) {
      const tickets = ticketsOf(row.tickets);
      let ready = true;
      for (const ticket of tickets) {
        const receipt = receipts.get(ticket.id);
        if (!receipt) {
          ready = false;
          continue;
        }
        if (receipt.status === 'error') {
          errors++;
          if (receipt.error === 'DeviceNotRegistered' && row.sentAt) {
            deadTokens.push({
              token: ticket.token,
              userId: row.userId,
              sentAt: row.sentAt,
            });
          }
        }
      }
      const expired =
        !!row.sentAt &&
        now.getTime() - row.sentAt.getTime() > RECEIPT_GIVE_UP_MS;
      if (ready || expired) done.push(row.id);
    }

    const removedTokens = await this.removeTokens(deadTokens);
    if (done.length) {
      await this.prisma.pushOutbox.updateMany({
        where: { id: { in: done } },
        data: { receiptsCheckedAt: now, tickets: Prisma.DbNull },
      });
    }
    if (errors || removedTokens) {
      this.logger.log(
        `Push receipts: ${errors} errors; removed ${removedTokens} unregistered tokens`,
      );
    }
    return { checked: done.length, removedTokens };
  }

  // Takes up to PUSH_CLAIM_BATCH due rows for this worker (see the class comment).
  private claim(now: Date): Promise<ClaimedRow[]> {
    const staleBefore = new Date(now.getTime() - PUSH_CLAIM_TIMEOUT_MS);
    return this.prisma.$queryRaw<ClaimedRow[]>`
      UPDATE "PushOutbox"
      SET status = 'SENDING', "claimedAt" = ${now}, attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM "PushOutbox"
        WHERE (status = 'PENDING' AND "sendAfter" <= ${now})
           OR (status = 'SENDING' AND "claimedAt" < ${staleBefore})
        ORDER BY "sendAfter"
        LIMIT ${PUSH_CLAIM_BATCH}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, "userId", kind, "circleId", "channelId", payload, attempts`;
  }

  private async sendRows(rows: ClaimedRow[], now: Date): Promise<SendResult> {
    const result: SendResult = { sent: 0, skipped: 0, failed: 0, retrying: 0 };
    const userIds = [...new Set(rows.map((r) => r.userId))];

    const [prefs, members, tokens] = await Promise.all([
      this.prisma.preferences.findMany({
        where: { userId: { in: userIds } },
        select: {
          userId: true,
          notifyCircles: true,
          notifyDailyReminder: true,
          notifyAnnouncements: true,
        },
      }),
      this.loadMembers(rows),
      this.prisma.pushToken.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, token: true },
      }),
    ]);
    const prefsOf = new Map(prefs.map((p) => [p.userId, p]));
    const memberOf = new Map(
      members.map((m) => [`${m.circleId}:${m.userId}`, m]),
    );
    const tokensOf = new Map<string, string[]>();
    for (const t of tokens) {
      tokensOf.set(t.userId, [...(tokensOf.get(t.userId) ?? []), t.token]);
    }

    // Decide skips; build one message per device for the rest.
    const messages: PushMessage[] = [];
    const plan: { row: ClaimedRow; from: number; to: string[] }[] = [];
    for (const row of rows) {
      if (!isNotificationKind(row.kind)) {
        await this.settle(row, now, 'FAILED', 'UNKNOWN_KIND');
        result.failed++;
        continue;
      }
      const def = NOTIFICATION_KINDS[row.kind];
      const skip = skipReason(
        def.globalSwitch,
        def.circleSwitch,
        row,
        prefsOf.get(row.userId),
        row.circleId
          ? memberOf.get(`${row.circleId}:${row.userId}`)
          : undefined,
        tokensOf.get(row.userId) ?? [],
      );
      if (skip) {
        await this.settle(row, now, 'SKIPPED', skip);
        result.skipped++;
        continue;
      }
      const to = tokensOf.get(row.userId)!;
      plan.push({ row, from: messages.length, to });
      for (const token of to) {
        messages.push({
          to: token,
          title: row.payload.title,
          body: row.payload.body,
          channelId: row.channelId,
          data: row.payload.data,
        });
      }
    }
    if (!plan.length) return result;

    const tickets = await this.provider.send(messages);
    const deadTokens: DeadToken[] = [];
    for (const { row, from, to } of plan) {
      const mine: PushTicket[] = to.map(
        (_, i) =>
          tickets[from + i] ?? {
            status: 'error',
            error: 'NoTicket',
            retryable: true,
          },
      );
      const ok: StoredTicket[] = [];
      const errors: Extract<PushTicket, { status: 'error' }>[] = [];
      mine.forEach((ticket, i) => {
        if (ticket.status === 'ok') ok.push({ id: ticket.id, token: to[i] });
        else {
          errors.push(ticket);
          if (ticket.error === 'DeviceNotRegistered') {
            deadTokens.push({ token: to[i], userId: row.userId, sentAt: now });
          }
        }
      });

      if (ok.length) {
        await this.finish(row, now, {
          status: 'SENT',
          sentAt: now,
          settledAt: now,
          tickets: ok as unknown as Prisma.InputJsonValue,
          error: errors.length ? errors[0].error : null,
        });
        result.sent++;
      } else if (errors.every((e) => e.error === 'DeviceNotRegistered')) {
        await this.settle(row, now, 'SKIPPED', 'NO_DEVICE');
        result.skipped++;
      } else if (
        errors.some((e) => e.retryable) &&
        row.attempts < PUSH_MAX_ATTEMPTS
      ) {
        await this.finish(row, now, {
          status: 'PENDING',
          claimedAt: null,
          sendAfter: new Date(now.getTime() + pushRetryDelayMs(row.attempts)),
          error: errors[0].error,
        });
        result.retrying++;
      } else {
        await this.settle(row, now, 'FAILED', errors[0]?.error ?? 'Unknown');
        result.failed++;
      }
    }
    await this.removeTokens(deadTokens);
    return result;
  }

  private async loadMembers(
    rows: ClaimedRow[],
  ): Promise<(MemberSwitches & { circleId: string; userId: string })[]> {
    const pairs = rows
      .filter((r) => r.circleId)
      .map((r) => ({ circleId: r.circleId!, userId: r.userId }));
    if (!pairs.length) return [];
    return this.prisma.circleMember.findMany({
      where: { OR: pairs },
      select: {
        circleId: true,
        userId: true,
        leftAt: true,
        notifyFinishes: true,
        notifyNudges: true,
        notifyEvening: true,
        circle: { select: { deletedAt: true } },
      },
    });
  }

  private settle(
    row: ClaimedRow,
    now: Date,
    status: 'SKIPPED' | 'FAILED',
    error: string,
  ): Promise<void> {
    return this.finish(row, now, { status, settledAt: now, error });
  }

  // Writes the outcome only if this worker's claim still stands.
  private async finish(
    row: ClaimedRow,
    now: Date,
    data: Prisma.PushOutboxUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.pushOutbox.updateMany({
      where: { id: row.id, status: 'SENDING', claimedAt: now },
      data,
    });
  }

  // delete dead tokens only if same user and not seen since the send
  private async removeTokens(dead: DeadToken[]): Promise<number> {
    if (!dead.length) return 0;
    const { count } = await this.prisma.pushToken.deleteMany({
      where: {
        OR: dead.map((d) => ({
          token: d.token,
          userId: d.userId,
          lastSeenAt: { lte: d.sentAt },
        })),
      },
    });
    return count;
  }
}
