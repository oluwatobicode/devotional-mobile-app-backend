import { Logger } from '@nestjs/common';
import { type Bytes, DecryptionError } from '../../../common/crypto/aes-gcm';
import type { UserKey } from '../../../common/crypto/user-key';
import type { PulledRow, UserKeySource } from './applier';

/**
 * Encryption for the private sync types (backend.md section 7). Every text the user writes is
 * encrypted with their data key before it is saved and decrypted only for their own pull.
 * Each field has its own context (part of the AAD `lamba:value:<context>`), so a ciphertext
 * moved into another column doesn't decrypt. Never rename one without migrating the data.
 *
 * PRIVACY: nothing here logs text. A row that can't be decrypted is logged by type, id and
 * error class only.
 */
export const TEXT_CONTEXT = {
  prayerPointText: 'prayerPoint.text',
  prayerPointTestimony: 'prayerPoint.testimony',
  prayerSessionNote: 'prayerSession.note',
  sermonNoteStoodOut: 'sermonNote.stoodOut',
  sermonNoteAction: 'sermonNote.action',
  sermonNoteVerses: 'sermonNote.verses',
} as const;
type Context = (typeof TEXT_CONTEXT)[keyof typeof TEXT_CONTEXT];

/** Encrypts a required text. */
export const seal = (key: UserKey, text: string, context: Context): Bytes =>
  key.encrypt(text, context);

/** Encrypts an optional text; nothing (or an empty string) is stored as null. */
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

/** A list of strings, encrypted as one JSON value (null when empty). */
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

/**
 * Turns stored rows into pulled changes with the user's key. A row that fails (wrong key,
 * tampered or corrupt ciphertext) is **left out** of the pull and logged by id and error class,
 * never its content. Left out rather than sent with empty text: the phone that wrote it still
 * has the text, and a pulled row with empty text would overwrite its good copy. The next edit
 * from that phone re-encrypts the row and it syncs again. The pull's cursor still moves past
 * it, so one bad row never blocks the rest.
 */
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
