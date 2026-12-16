import { z } from 'zod';
import type { Bytes } from '../../../common/crypto/aes-gcm';
import { textField, timeField } from '../dto/fields';
import { incomingWins } from '../merge';
import {
  APPLIED,
  type SyncApplier,
  iso,
  registerApplier,
  reject,
} from './applier';
import {
  TEXT_CONTEXT,
  openList,
  openOptional,
  openRows,
  sealList,
  sealOptional,
} from './private-text';
import { sermonIdField } from './sermon-progress.applier';

export const MAX_NOTE_FIELD = 5000;
export const MAX_NOTE_VERSES = 30;

// sermon note: latest updatedAt wins; delete tombstones; fields encrypted
const ref = { sermonId: sermonIdField, updatedAt: timeField };
export const sermonNoteChangeSchema = z.discriminatedUnion('op', [
  z.object({
    type: z.literal('sermonNote'),
    op: z.literal('upsert'),
    data: z.object({
      ...ref,
      stoodOut: textField(MAX_NOTE_FIELD).default(''),
      verses: z.array(textField(100)).max(MAX_NOTE_VERSES).default([]),
      action: textField(MAX_NOTE_FIELD).default(''),
    }),
  }),
  z.object({
    type: z.literal('sermonNote'),
    op: z.literal('delete'),
    data: z.object(ref),
  }),
]);
export type SermonNoteChange = z.output<typeof sermonNoteChangeSchema>;

// The columns a winning edit (or delete) sets.
interface NoteFields {
  stoodOutEnc: Bytes | null;
  versesEnc: Bytes | null;
  actionEnc: Bytes | null;
  updatedAt: Date;
  deletedAt: Date | null;
  // The server's time the delete was stored (cleanup counts its 90 days from it).
  tombstonedAt: Date | null;
}

export const sermonNoteApplier: SyncApplier<SermonNoteChange> = {
  type: 'sermonNote',
  table: 'SermonNote',
  schema: sermonNoteChangeSchema,
  key: ({ data }) => data.sermonId,

  async apply({ tx, userId, userKey, now }, change) {
    const { sermonId, updatedAt } = change.data;
    const deleting = change.op === 'delete';
    const where = { userId_sermonId: { userId, sermonId } };
    const existing = await tx.sermonNote.findUnique({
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
    if (!existing) {
      const sermon = await tx.sermon.findUnique({
        where: { id: sermonId },
        select: { id: true },
      });
      if (!sermon) return reject('UNKNOWN_SERMON');
    }

    let fields: NoteFields;
    if (change.op === 'delete') {
      fields = {
        stoodOutEnc: null,
        versesEnc: null,
        actionEnc: null,
        updatedAt,
        deletedAt: updatedAt,
        tombstonedAt: now,
      };
    } else {
      const key = await userKey();
      const d = change.data;
      fields = {
        stoodOutEnc: sealOptional(
          key,
          d.stoodOut,
          TEXT_CONTEXT.sermonNoteStoodOut,
        ),
        versesEnc: sealList(key, d.verses, TEXT_CONTEXT.sermonNoteVerses),
        actionEnc: sealOptional(key, d.action, TEXT_CONTEXT.sermonNoteAction),
        updatedAt,
        deletedAt: null,
        tombstonedAt: null,
      };
    }
    if (existing) {
      await tx.sermonNote.update({ where, data: fields });
    } else {
      await tx.sermonNote.create({ data: { userId, sermonId, ...fields } });
    }
    return APPLIED;
  },

  async load(tx, userId, revs, userKey) {
    const rows = await tx.sermonNote.findMany({
      where: { userId, rev: { in: revs } },
    });
    return openRows(
      'sermonNote',
      rows,
      (row) => row.sermonId,
      userKey,
      (row, key) => ({
        rev: row.rev,
        change: row.deletedAt
          ? {
              type: 'sermonNote',
              op: 'delete',
              data: { sermonId: row.sermonId, updatedAt: iso(row.updatedAt) },
            }
          : {
              type: 'sermonNote',
              op: 'upsert',
              data: {
                sermonId: row.sermonId,
                stoodOut:
                  openOptional(
                    key,
                    row.stoodOutEnc,
                    TEXT_CONTEXT.sermonNoteStoodOut,
                  ) ?? '',
                verses: openList(
                  key,
                  row.versesEnc,
                  TEXT_CONTEXT.sermonNoteVerses,
                ),
                action:
                  openOptional(
                    key,
                    row.actionEnc,
                    TEXT_CONTEXT.sermonNoteAction,
                  ) ?? '',
                updatedAt: iso(row.updatedAt),
              },
            },
      }),
    );
  },
};

export const sermonNote = registerApplier(sermonNoteApplier);
