import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client';
import { userSyncLockKey } from '../../prisma/user-sync-lock';
import {
  type Actor,
  actorOf,
  type NotificationContent,
  type NotificationKind,
  type NotificationParams,
  NOTIFICATION_KINDS,
  type PushChannel,
} from './notification-kinds';

/** What `notify` is asked to send. */
export interface NotifyInput<K extends NotificationKind> {
  kind: K;
  /** Recipients (user ids). Repeats are ignored. */
  to: string | readonly string[];
  params: NotificationParams[K];
  /** The inbox item's id; only for one recipient (a milestone's fixed id). Default `srv-<uuid>`. */
  inboxItemId?: string;
  /** The server's time (and the inbox item's `createdAt`). Default: now. */
  now?: Date;
  /**
   * Only one of the kind's channels: `inbox` (no push) or `push` (no inbox item). Default:
   * everything the kind makes. Used by staff campaigns (5.6), whose channel staff choose.
   */
  only?: 'inbox' | 'push';
}

/** What happened for one recipient. */
export interface NotifyOutcome {
  userId: string;
  /** The inbox item made or updated (`null` for push-only kinds). */
  inboxItemId: string | null;
  /** The push row made or updated (`null` for inbox-only kinds). */
  outboxId: string | null;
  /** `created`, `batched` (merged into a waiting push), or `exists` (fixed id already there). */
  result: 'created' | 'batched' | 'exists';
}

/** The `payload` of a `PushOutbox` row: what Expo gets, minus `to` and `channelId`. */
export interface PushPayload {
  title: string;
  body: string;
  data: {
    url: string;
    inboxItem?: {
      id: string;
      title: string;
      body: string;
      href: string;
      icon?: string;
      avatar?: { letter: string; color: string };
      kind?: 'invite';
      createdAt: string;
    };
  };
}

/** The `params` of a `PushOutbox` row: the kind's params and everyone merged into a batch. */
interface StoredParams {
  params: object;
  actors: Actor[];
}

/**
 * Makes notifications **inside the caller's transaction** (docs/backend.md §9): the inbox
 * items and `PushOutbox` rows commit with the action that caused them, or not at all, so a
 * push is never sent for something that didn't save. The push worker sends the rows later.
 *
 * Inbox items are synced rows (`rev`), so this takes each recipient's sync lock first, in a
 * fixed order (sorted ids). Postgres advisory locks are re-entrant, so a caller that already
 * holds a recipient's lock (a sync applier) is fine. A caller that also holds another user's
 * lock can deadlock with a transaction locking the same two users the other way round;
 * Postgres then fails one of them (a retryable 500), never both silently.
 *
 * Switches are not checked here: the inbox shows everything, and the worker checks the
 * switches when it sends, so a switch turned off after the action still counts.
 */
export async function notify<K extends NotificationKind>(
  tx: Prisma.TransactionClient,
  input: NotifyInput<K>,
): Promise<NotifyOutcome[]> {
  const def = NOTIFICATION_KINDS[input.kind];
  const useInbox = def.inbox && input.only !== 'push';
  const usePush = def.push && input.only !== 'inbox';
  const now = input.now ?? new Date();
  const recipients = [
    ...new Set(typeof input.to === 'string' ? [input.to] : input.to),
  ].sort();
  if (input.inboxItemId && recipients.length !== 1) {
    throw new Error('notify: a fixed inboxItemId needs exactly one recipient');
  }

  for (const userId of recipients) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(userId)}))`;
  }

  const actor = actorOf(input.params);
  const batchKey =
    usePush && def.batch ? def.batch.key(input.params) : undefined;
  const circleId = def.circleId(input.params);
  const outcomes: NotifyOutcome[] = [];

  for (const userId of recipients) {
    if (batchKey) {
      const merged = await mergeIntoBatch(tx, {
        userId,
        batchKey,
        kind: input.kind,
        params: input.params,
        actor,
      });
      if (merged) {
        outcomes.push(merged);
        continue;
      }
    }

    let inboxItemId: string | null = null;
    const actors = actor ? [actor] : [];
    const content = def.content(input.params, actors);
    if (useInbox) {
      inboxItemId = input.inboxItemId ?? `srv-${randomUUID()}`;
      if (input.inboxItemId) {
        const existing = await tx.inboxItem.findUnique({
          where: { id: inboxItemId },
          select: { userId: true },
        });
        if (existing) {
          if (existing.userId !== userId) {
            throw new Error(
              'notify: that inbox item id belongs to someone else',
            );
          }
          outcomes.push({
            userId,
            inboxItemId,
            outboxId: null,
            result: 'exists',
          });
          continue;
        }
      }
      await tx.inboxItem.create({
        data: {
          id: inboxItemId,
          userId,
          ...inboxColumns(content),
          createdAt: now,
        },
      });
    }

    let outboxId: string | null = null;
    if (usePush) {
      const row = await tx.pushOutbox.create({
        data: {
          userId,
          inboxItemId,
          kind: input.kind,
          circleId,
          channelId: def.channel satisfies PushChannel,
          payload: asJson(pushPayload(content, inboxItemId, now)),
          params: asJson({
            params: input.params,
            actors,
          } satisfies StoredParams),
          batchKey: batchKey ?? null,
          sendAfter: new Date(
            now.getTime() + (batchKey ? def.batch!.windowMs : 0),
          ),
          createdAt: now,
        },
        select: { id: true },
      });
      outboxId = row.id;
    }
    outcomes.push({ userId, inboxItemId, outboxId, result: 'created' });
  }
  return outcomes;
}

/**
 * Adds one more notification to a waiting batch (same recipient and key, still `PENDING`):
 * the push and the inbox item get the merged text ("Mummy and 2 others…"), the inbox item
 * shows as unread again, and the push keeps its first `sendAfter`, so the window isn't
 * stretched. A row a worker has already taken (`SENDING`) or sent starts a new window.
 *
 * `FOR UPDATE` waits for a worker's claim in progress; the claim then makes the row
 * `SENDING`, which this no longer matches. The same person twice changes nothing.
 */
async function mergeIntoBatch<K extends NotificationKind>(
  tx: Prisma.TransactionClient,
  args: {
    userId: string;
    batchKey: string;
    kind: K;
    params: NotificationParams[K];
    actor: Actor | null;
  },
): Promise<NotifyOutcome | null> {
  const [row] = await tx.$queryRaw<
    {
      id: string;
      inboxItemId: string | null;
      params: StoredParams | null;
      createdAt: Date;
    }[]
  >`
    SELECT id, "inboxItemId", params, "createdAt" FROM "PushOutbox"
    WHERE "userId" = ${args.userId} AND "batchKey" = ${args.batchKey} AND status = 'PENDING'
    FOR UPDATE`;
  if (!row) return null;

  const outcome: NotifyOutcome = {
    userId: args.userId,
    inboxItemId: row.inboxItemId,
    outboxId: row.id,
    result: 'batched',
  };
  const actors = row.params?.actors ?? [];
  if (args.actor && actors.some((a) => a.id === args.actor!.id)) return outcome;
  if (args.actor) actors.push(args.actor);

  const def = NOTIFICATION_KINDS[args.kind];
  const content = def.content(args.params, actors);
  await tx.pushOutbox.update({
    where: { id: row.id },
    data: {
      payload: asJson(pushPayload(content, row.inboxItemId, row.createdAt)),
      params: asJson({ params: args.params, actors } satisfies StoredParams),
      batchCount: { increment: 1 },
    },
  });
  if (row.inboxItemId) {
    await tx.inboxItem.updateMany({
      where: { id: row.inboxItemId, userId: args.userId },
      data: { ...inboxColumns(content), readAt: null, dismissedAt: null },
    });
  }
  return outcome;
}

/** Our own plain objects (strings, numbers, nested objects) as a Prisma JSON value. */
const asJson = (value: unknown): Prisma.InputJsonValue =>
  value as Prisma.InputJsonValue;

function inboxColumns(content: NotificationContent) {
  return {
    title: content.title,
    body: content.body,
    href: content.href,
    icon: content.icon ?? null,
    avatar: content.avatar ? { ...content.avatar } : Prisma.DbNull,
    kind: content.kind ?? null,
  };
}

/** The push as the app's docs describe it (`data.url`, and `data.inboxItem` to show at once). */
export function pushPayload(
  content: NotificationContent,
  inboxItemId: string | null,
  createdAt: Date,
): PushPayload {
  return {
    title: content.title,
    body: content.body,
    data: {
      url: content.href,
      ...(inboxItemId && {
        inboxItem: {
          id: inboxItemId,
          title: content.title,
          body: content.body,
          href: content.href,
          ...(content.icon && { icon: content.icon }),
          ...(content.avatar && { avatar: content.avatar }),
          ...(content.kind && { kind: content.kind }),
          createdAt: createdAt.toISOString(),
        },
      }),
    },
  };
}

/**
 * The injectable face of `notify`, for feature services (nudges, gaps, requests, invites).
 * Always pass the action's transaction: `this.notifications.notify(tx, { … })`.
 */
@Injectable()
export class NotificationsService {
  notify<K extends NotificationKind>(
    tx: Prisma.TransactionClient,
    input: NotifyInput<K>,
  ): Promise<NotifyOutcome[]> {
    return notify(tx, input);
  }
}
