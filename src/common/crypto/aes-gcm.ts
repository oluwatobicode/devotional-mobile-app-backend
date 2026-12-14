import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM helpers. Pure functions: no Nest, no env, no I/O.
 *
 * Every blob this file produces has the same layout:
 *
 *   version (1 byte) | iv (12 bytes) | tag (16 bytes) | ciphertext
 *
 * - Values (prayer point text, notes, Apple tokens…) are encrypted with the
 *   user's data key. `version` is the value format, currently 1. The AAD is
 *   `lamba:value:<context>` (context defaults to ""), so a ciphertext copied
 *   into another column with a different context fails to decrypt. Use a
 *   stable `model.field` context, e.g. `prayerPoint.text`. The context is
 *   part of the stored data's identity: never rename one without migrating.
 * - Wrapped data keys are encrypted with a master key. There `version` is
 *   the master key's version (see master-key.ts). A user's key
 *   (`User.dekWrapped`) has AAD `lamba:dek:v2:<userId>`, so it only unwraps
 *   for that user (one copied onto another row fails). A detached one-off key
 *   (CryptoService.sealDetached) has AAD `lamba:detached-key:v1`, so the two
 *   kinds can't stand in for each other. `lamba:dek:v1` (no user id) is the
 *   old user-key AAD: still read, and rewrapped as v2 on first use.
 *
 * The version byte is covered by the AAD too, so changing it fails the tag
 * check even if a future version used the same key.
 */

/** Database `Bytes` columns (what Prisma reads and writes). */
export type Bytes = Uint8Array<ArrayBuffer>;

export const VALUE_FORMAT_VERSION = 1;
export const KEY_LENGTH = 32;
export const IV_LENGTH = 12;
export const TAG_LENGTH = 16;
export const HEADER_LENGTH = 1 + IV_LENGTH + TAG_LENGTH;

/** AAD prefix for user values; the caller's context is appended. */
export const VALUE_AAD_PREFIX = 'lamba:value:';
/** AAD prefix for a user's wrapped data key; the user id is appended. */
export const USER_DEK_AAD_PREFIX = 'lamba:dek:v2:';
/** The old AAD for users' wrapped data keys (not bound to the user). Read only. */
export const LEGACY_DEK_AAD = 'lamba:dek:v1';
/** AAD for the one-off keys of detached seals. */
export const DETACHED_KEY_AAD = 'lamba:detached-key:v1';

/** The AAD of `userId`'s wrapped data key. */
export function userDekAad(userId: string): string {
  if (!userId) throw new RangeError('a user id is required');
  return USER_DEK_AAD_PREFIX + userId;
}

const ALGORITHM = 'aes-256-gcm';

/**
 * Thrown when a blob can't be decrypted: wrong key, wrong context, unknown
 * version, truncated or tampered with. The message never contains key
 * material or plaintext.
 */
export class DecryptionError extends Error {
  constructor(
    reason = 'the data is corrupt or was encrypted with another key',
  ) {
    super(`Could not decrypt: ${reason}.`);
    this.name = 'DecryptionError';
  }
}

/** A new random 32-byte data key. */
export function generateDataKey(): Buffer {
  return randomBytes(KEY_LENGTH);
}

/** Encrypts `plaintext` with a user's data key. Two calls never give the same bytes. */
export function encrypt(
  key: Uint8Array,
  plaintext: string,
  context = '',
): Bytes {
  return seal(
    key,
    VALUE_FORMAT_VERSION,
    Buffer.from(plaintext, 'utf8'),
    VALUE_AAD_PREFIX + context,
  );
}

/** Reverses `encrypt`. Throws `DecryptionError` if anything doesn't match. */
export function decrypt(
  key: Uint8Array,
  data: Uint8Array,
  context = '',
): string {
  if (versionOf(data) !== VALUE_FORMAT_VERSION) {
    throw new DecryptionError('unknown format version');
  }
  return open(key, data, VALUE_AAD_PREFIX + context).toString('utf8');
}

/** The version byte of a blob (no checks beyond "it has one"). */
export function versionOf(data: Uint8Array): number {
  if (data.length < HEADER_LENGTH) {
    throw new DecryptionError('the data is too short');
  }
  return data[0];
}

/**
 * Low level: `version | iv | tag | ciphertext` with AAD = version byte + `aad`.
 * Exported for the master-key wrapping; prefer `encrypt`.
 */
export function seal(
  key: Uint8Array,
  version: number,
  plaintext: Uint8Array,
  aad: string,
): Bytes {
  assertKey(key);
  if (!Number.isInteger(version) || version < 1 || version > 255) {
    throw new RangeError('version must be 1..255');
  }
  const header = Buffer.from([version]);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_LENGTH,
  });
  cipher.setAAD(Buffer.concat([header, Buffer.from(aad, 'utf8')]));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), ciphertext]);
}

/** Low level: reverses `seal`. The caller checks the version first. */
export function open(key: Uint8Array, data: Uint8Array, aad: string): Buffer {
  assertKey(key);
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf.length < HEADER_LENGTH) {
    throw new DecryptionError('the data is too short');
  }
  const header = buf.subarray(0, 1);
  const iv = buf.subarray(1, 1 + IV_LENGTH);
  const tag = buf.subarray(1 + IV_LENGTH, HEADER_LENGTH);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: TAG_LENGTH,
    });
    decipher.setAAD(Buffer.concat([header, Buffer.from(aad, 'utf8')]));
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(buf.subarray(HEADER_LENGTH)),
      decipher.final(),
    ]);
  } catch {
    throw new DecryptionError();
  }
}

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_LENGTH) {
    // Never include the key itself.
    throw new RangeError(`key must be ${KEY_LENGTH} bytes`);
  }
}
