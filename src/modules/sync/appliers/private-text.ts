import { Logger } from '@nestjs/common';
import { type Bytes, DecryptionError } from '../../../common/crypto/aes-gcm';
import type { UserKey } from '../../../common/crypto/user-key';
import type { PulledRow, UserKeySource } from './applier';

// private text encryption; contexts are part of the aad, never rename; never log text
export const TEXT_CONTEXT = {
  prayerPointText: 'prayerPoint.text',
  prayerPointTestimony: 'prayerPoint.testimony',
  prayerSessionNote: 'prayerSession.note',
  sermonNoteStoodOut: 'sermonNote.stoodOut',
  sermonNoteAction: 'sermonNote.action',
  sermonNoteVerses: 'sermonNote.verses',
} as const;
type Context = (typeof TEXT_CONTEXT)[keyof typeof TEXT_CONTEXT];

// Encrypts a required text.
export const seal = (key: UserKey, text: string, context: Context): Bytes =>
  key.encrypt(text, context);

// Encrypts an optional text; nothing (or an empty string) is stored as null.
export const sealOptional = (
  key: UserKey,
  text: string | null | undefined,
  context: Context,
): Bytes | null => (text ? key.encrypt(text, context) : null);

export const open = (key: UserKey, data: Uint8Array, context: Context) =>
  key.decrypt(data, context);

export const openOptional = (
  key: UserKey,
  data: Uint8Array | null,
  context: Context,
): string | null => (data ? key.decrypt(data, context) : null);

// A list of strings, encrypted as one JSON value (null when empty).
export const sealList = (
  key: UserKey,
  list: readonly string[],
  context: Context,
): Bytes | null =>
  list.length ? key.encrypt(JSON.stringify(list), context) : null;

export function openList(
  key: UserKey,
  data: Uint8Array | null,
  context: Context,
): string[] {
  if (!data) return [];
  const value: unknown = JSON.parse(key.decrypt(data, context));
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new DecryptionError('the list has the wrong shape');
  }
  return value;
}

const logger = new Logger('SyncPull');

// undecryptable rows are left out of the pull (never sent empty), cursor still moves
export async function openRows<R>(
  type: string,
  rows: readonly R[],
  idOf: (row: R) => string,
  userKey: UserKeySource,
  toChange: (row: R, key: UserKey) => PulledRow,
): Promise<PulledRow[]> {
  if (!rows.length) return [];
  let key: UserKey;
  try {
    key = await userKey();
  } catch (err) {
    // The user's own key doesn't unwrap: nothing private can be read. Other types still pull.
    if (!(err instanceof DecryptionError)) throw err;
    logger.error(`Left ${rows.length} ${type} rows out of a pull: ${err.name}`);
    return [];
  }
  const out: PulledRow[] = [];
  for (const row of rows) {
    try {
      out.push(toChange(row, key));
    } catch (err) {
      logger.error(
        `Left ${type} ${idOf(row)} out of a pull: ${err instanceof Error ? err.name : 'unknown error'}`,
      );
    }
  }
  return out;
}
