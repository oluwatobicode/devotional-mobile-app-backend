import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { Bytes } from '../../../common/crypto/aes-gcm';
import { classifyThemes } from '../../word-of-the-day/theme-classifier';
import { clientIdField, textField, timeField } from '../dto/fields';
import { incomingWins } from '../merge';
import {
  MAX_VERSE_REF_LENGTH,
  parseVerseRef,
  verseRefName,
} from '../verse-refs';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';
import {
  TEXT_CONTEXT,
  open,
  openOptional,
  openRows,
  seal,
  sealOptional,
} from './private-text';

export const MAX_POINT_TEXT = 2000;
export const MAX_TESTIMONY = 5000;
export const MAX_POINT_VERSES = 20;

/**
 * A prayer point, as the app's `PrayerPoint`:
 * `{ id, text, verses: [{ ref: "Philippians 4:6–7", suggested }], createdAt?, answeredAt?, testimony?, updatedAt }`.
 * `updatedAt` is not in the app's store yet: the phone stamps it on every edit (add, answer,
 * reopen, remove a verse). Removing a point is `op: "delete"` with `{ id, updatedAt }`.
 *
 * Per point, the latest `updatedAt` wins the whole point, verses included (the list is
 * replaced, in the order sent). A delete is a newer edit that leaves a tombstone, so an older
 * edit from another phone can't bring the point back; a newer one can. On a tie the delete
 * wins. A delete for a point the server never saw still leaves a tombstone.
 *
 * Ids are the phone's and unique per user (the key is `(userId, id)`), so two users with the same
 * id (the app's demo points `p1` / `p2`) each keep their own point.
 *
 * A verse whose reference can't be read, or is out of range, is dropped and the point kept
 * with its other verses (logged by count only, never the text): the app's own `parseRef` is
 * looser than the server's chapter checks, and a point must never be lost for one verse.
 *
 * `text` and `testimony` are encrypted with the user's key. `themes` (backend.md section 12)
 * are worked out from the plain text in memory on every winning edit and stored as plain tags
 * (section 7 accepts that); a tombstone keeps no text, testimony, themes or verses.
 */
const verseField = z
  .object({ ref: z.string(), suggested: z.boolean() })
  .transform((v) => {
    const parsed =
      v.ref.length <= MAX_VERSE_REF_LENGTH ? parseVerseRef(v.ref) : undefined;
    // Unreadable: dropped by the applier (null), the point is kept.
    return parsed ? { ...parsed, suggested: v.suggested } : null;
  });

const logger = new Logger('SyncPush');

export const prayerPointChangeSchema = z.discriminatedUnion('op', [
  z.object({
    type: z.literal('prayerPoint'),
    op: z.literal('upsert'),
    data: z.object({
      id: clientIdField,
      text: textField(MAX_POINT_TEXT).refine(
        (t) => t.trim() !== '',
        'Please write the prayer point.',
      ),
      verses: z.array(verseField).max(MAX_POINT_VERSES).default([]),
      createdAt: timeField.optional(),
      answeredAt: timeField.nullish(),
      testimony: textField(MAX_TESTIMONY).nullish(),
      updatedAt: timeField,
    }),
  }),
  z.object({
    type: z.literal('prayerPoint'),
    op: z.literal('delete'),
    data: z.object({ id: clientIdField, updatedAt: timeField }),
  }),
]);
export type PrayerPointChange = z.output<typeof prayerPointChangeSchema>;

/** The columns a winning edit (or delete) sets. */
interface PointFields {
  textEnc: Bytes;
  themes: string[];
  testimonyEnc: Bytes | null;
  answeredAt: Date | null;
  updatedAt: Date;
  deletedAt: Date | null;
  /** The server's time the delete was stored (cleanup counts its 90 days from it). */
  tombstonedAt: Date | null;
}

export const prayerPointApplier: SyncApplier<PrayerPointChange> = {
  type: 'prayerPoint',
  table: 'PrayerPoint',
  schema: prayerPointChangeSchema,
  key: ({ data }) => data.id,

  async apply({ tx, userId, userKey, now }, change) {
    const { id, updatedAt } = change.data;
    const deleting = change.op === 'delete';
    const where = { userId_id: { userId, id } };
    const existing = await tx.prayerPoint.findUnique({
      where,
      select: { updatedAt: true, deletedAt: true },
    });
    if (
      existing &&
      !incomingWins(
        { at: updatedAt, deleted: deleting },
        { at: existing.updatedAt, deleted: !!existing.deletedAt },
      )
    ) {
      return APPLIED;
    }

    const key = await userKey();
    let fields: PointFields;
    if (change.op === 'delete') {
      fields = {
        // The column is required; a tombstone keeps an empty text, nothing else.
        textEnc: seal(key, '', TEXT_CONTEXT.prayerPointText),
        themes: [],
        testimonyEnc: null,
        answeredAt: null,
        updatedAt,
        deletedAt: updatedAt,
        tombstonedAt: now,
      };
    } else {
      const d = change.data;
      fields = {
        textEnc: seal(key, d.text, TEXT_CONTEXT.prayerPointText),
        themes: classifyThemes(d.text),
        testimonyEnc: sealOptional(
          key,
          d.testimony,
          TEXT_CONTEXT.prayerPointTestimony,
        ),
        answeredAt: d.answeredAt ?? null,
        updatedAt,
        deletedAt: null,
        tombstonedAt: null,
      };
    }
    const sent = change.op === 'upsert' ? change.data.verses : [];
    const readable = sent.filter((v) => v !== null);
    if (readable.length < sent.length) {
      logger.warn(
        `Dropped ${sent.length - readable.length} unreadable verse reference(s) from a prayer point`,
      );
    }
    const verses = readable.map((v, position) => ({ ...v, position }));
    const createdAt =
      change.op === 'upsert' ? change.data.createdAt : undefined;

    if (!existing) {
      await tx.prayerPoint.create({
        data: {
          id,
          userId,
          ...fields,
          createdAt: createdAt ?? updatedAt,
          verses: { create: verses },
        },
      });
      return APPLIED;
    }
    await tx.prayerPoint.update({
      where,
      data: {
        ...fields,
        ...(createdAt ? { createdAt } : {}),
        verses: { deleteMany: {}, create: verses },
      },
    });
    return APPLIED;
  },

  async load(tx, userId, revs, userKey) {
    const rows = await tx.prayerPoint.findMany({
      where: { userId, rev: { in: revs } },
      include: { verses: { orderBy: { position: 'asc' } } },
    });
    return openRows(
      'prayerPoint',
      rows,
      (row) => row.id,
      userKey,
      (row, key) => {
        if (row.deletedAt) {
          return {
            rev: row.rev,
            change: {
              type: 'prayerPoint',
              op: 'delete',
              data: { id: row.id, updatedAt: iso(row.updatedAt) },
            },
          };
        }
        const testimony = openOptional(
          key,
          row.testimonyEnc,
          TEXT_CONTEXT.prayerPointTestimony,
        );
        return {
          rev: row.rev,
          change: {
            type: 'prayerPoint',
            op: 'upsert',
            data: {
              id: row.id,
              text: open(key, row.textEnc, TEXT_CONTEXT.prayerPointText),
              verses: row.verses.map((v) => ({
                ref: verseRefName(v),
                suggested: v.suggested,
              })),
              createdAt: iso(row.createdAt),
              // Left out when empty, as the app's optional fields are.
              answeredAt: row.answeredAt ? iso(row.answeredAt) : undefined,
              testimony: testimony ?? undefined,
              updatedAt: iso(row.updatedAt),
            },
          },
        };
      },
    );
  },
};

export const prayerPoint = registerApplier(prayerPointApplier);
