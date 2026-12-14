import bcrypt from 'bcrypt';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** bcrypt work factor (docs/backend.md section 6). */
export const BCRYPT_COST = 12;
export const PASSWORD_MIN_LENGTH = 8;
/** bcrypt ignores everything after 72 bytes, so longer passwords are refused. */
export const PASSWORD_MAX_BYTES = 72;

export const PASSWORD_MESSAGES = {
  TOO_SHORT: `Your password needs at least ${PASSWORD_MIN_LENGTH} characters.`,
  TOO_LONG: 'That password is too long. Please use a shorter one.',
  TOO_COMMON:
    'That password is too common and easy to guess. Please choose another.',
  SAME_AS_DETAILS:
    'Your password can’t be your email or name. Please choose another.',
} as const;

/**
 * Passwords are hashed in Unicode NFC form, so the same password typed on
 * different keyboards (e.g. "ẹ" as one or two code points) still matches.
 */
const normalize = (password: string): string => password.normalize('NFC');

export async function hashPassword(password: string): Promise<string> {
  const normalized = normalize(password);
  if (Buffer.byteLength(normalized, 'utf8') > PASSWORD_MAX_BYTES) {
    // checkPasswordStrength() should have caught this; never truncate silently.
    throw new RangeError(PASSWORD_MESSAGES.TOO_LONG);
  }
  return bcrypt.hash(normalized, BCRYPT_COST);
}

/** False for a wrong password, a missing hash, or one bcrypt can't read. */
export async function verifyPassword(
  password: string,
  hash: string | null | undefined,
): Promise<boolean> {
  const normalized = normalize(password);
  if (!hash || Buffer.byteLength(normalized, 'utf8') > PASSWORD_MAX_BYTES) {
    return false;
  }
  try {
    return await bcrypt.compare(normalized, hash);
  } catch {
    return false;
  }
}

/**
 * A friendly message saying what's wrong with a new password, or null if it's
 * fine. Rules: at least 8 characters, at most 72 bytes, not one of the 10,000
 * most common passwords, not the user's email (or its name part) or name.
 */
export function checkPasswordStrength(
  password: string,
  details: { email?: string | null; name?: string | null } = {},
): string | null {
  const normalized = normalize(password);
  if ([...normalized].length < PASSWORD_MIN_LENGTH) {
    return PASSWORD_MESSAGES.TOO_SHORT;
  }
  if (Buffer.byteLength(normalized, 'utf8') > PASSWORD_MAX_BYTES) {
    return PASSWORD_MESSAGES.TOO_LONG;
  }

  const folded = fold(normalized);
  if (commonPasswords().has(folded)) return PASSWORD_MESSAGES.TOO_COMMON;

  const email = details.email ? fold(details.email) : '';
  const personal = [email, email.split('@')[0], fold(details.name ?? '')];
  if (personal.some((value) => value && value === folded)) {
    return PASSWORD_MESSAGES.SAME_AS_DETAILS;
  }
  return null;
}

/** Lowercased, without spaces: how passwords are compared to the lists. */
const fold = (value: string): string =>
  value.normalize('NFC').toLowerCase().replace(/\s+/g, '');

let common: ReadonlySet<string> | undefined;

/** The common-password list, loaded once. */
export function commonPasswords(): ReadonlySet<string> {
  common ??= new Set(
    readFileSync(join(__dirname, 'common-passwords.txt'), 'utf8')
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('#')),
  );
  return common;
}
