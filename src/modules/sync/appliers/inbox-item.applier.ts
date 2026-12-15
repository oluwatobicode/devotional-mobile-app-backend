import { z } from 'zod';
import { inboxItemView } from '../../notifications/inbox.view';
import { clientIdField, timeField } from '../dto/fields';
import { earliest, sameTime } from '../merge';
import {
  APPLIED,
  type SyncApplier,
  isoOrNull,
  registerApplier,
  reject,
} from './applier';

/**
 * Read or dismissed state of an inbox item the server made: `{ id, readAt?, dismissedAt? }`.
 * The app keeps these as `inbox.readIds` and `inbox.dismissedIds`. Phones can't create inbox
 * items through sync: the server makes every one (`notify`, block 4.3: circle events, and a
 * milestone's badge when a `milestone` is pushed). An id the user doesn't have is refused.
 *
 * Add-only per field: once read (or dismissed), always; the earliest time is kept. (The server
 * itself clears both when a batched item gets news: "Mummy and 2 others prayed…".)
 * A pull returns the whole item in the app's shape (`InboxItemView`, as GET /me/inbox) plus
 * `readAt` / `dismissedAt`, dismissed items included.
 */
export const inboxItemChangeSchema = z.object({
  type: z.literal('inboxItem'),
  op: z.literal('upsert'),
  data: z
    .object({
      id: clientIdField,
      readAt: timeField.optional(),
      dismissedAt: timeField.optional(),
    })
    .refine((d) => d.readAt || d.dismissedAt, 'Send readAt or dismissedAt.'),
});
export type InboxItemChange = z.output<typeof inboxItemChangeSchema>;

export const inboxItemApplier: SyncApplier<InboxItemChange> = {
  type: 'inboxItem',
  table: 'InboxItem',
  schema: inboxItemChangeSchema,
  key: ({ data }) => data.id,

  async apply({ tx, userId }, { data }) {
    const existing = await tx.inboxItem.findFirst({
      where: { id: data.id, userId },
      select: { readAt: true, dismissedAt: true },
    });
    if (!existing) return reject('UNKNOWN_INBOX_ITEM');
    const readAt = earliest(existing.readAt, data.readAt ?? null);
    const dismissedAt = earliest(
      existing.dismissedAt,
      data.dismissedAt ?? null,
    );
    if (
      sameTime(readAt, existing.readAt) &&
      sameTime(dismissedAt, existing.dismissedAt)
    ) {
      return APPLIED;
    }
    await tx.inboxItem.update({
      where: { id: data.id },
      data: { readAt, dismissedAt },
    });
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.inboxItem.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'inboxItem',
        op: 'upsert',
        data: {
          ...inboxItemView(row),
          readAt: isoOrNull(row.readAt),
          dismissedAt: isoOrNull(row.dismissedAt),
        },
      },
    }));
  },
};

export const inboxItem = registerApplier(inboxItemApplier);
