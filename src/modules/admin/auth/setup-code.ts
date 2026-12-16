import { randomBytes } from 'node:crypto';
import { safeEqual, sha256 } from '../../../common/utils/token';
import { base32Encode } from './totp';

/**
 * The one-time staff setup code (Phase 5 review). Until a staff member turns two-factor on,
 * their password alone would let anyone enrol an authenticator, so the setup step also asks
 * for this code. A super admin gets it from `npm run admin:create` (or `--reset-totp`), or
 * from `PATCH /v1/admin/users/:id/staff-role`, and hands it over privately.
 *
 * - 12 base32 characters (60 random bits), shown as `XXXX-XXXX-XXXX`; typed in any case,
 *   with or without the dashes and spaces.
 * - Stored only as its SHA-256 (`User.totpSetupCodeHash`), with an expiry
 *   (`totpSetupCodeExpiresAt`, 24 hours). A new code replaces the old one; turning two-factor
 *   on clears it (so it is used once). Wrong tries count toward the TOTP lockout (5 → 15 min).
 */
export const STAFF_SETUP_CODE_TTL_MS = 24 * 60 * 60 * 1000;

/** Characters of the code (base32: no 0, 1, 8 or 9, so nothing to confuse with O / I / B / g). */
const LENGTH = 12;

export interface StaffSetupCode {
  /** Shown once (to the super admin), never stored or logged. */
  code: string;
  /** What `User.totpSetupCodeHash` stores. */
  hash: string;
  expiresAt: Date;
}

/** A new code, its hash and when it expires. */
export function newStaffSetupCode(now: Date): StaffSetupCode {
  const raw = base32Encode(randomBytes(8)).slice(0, LENGTH);
  return {
    code: raw.match(/.{4}/g)!.join('-'),
    hash: hashStaffSetupCode(raw),
    expiresAt: new Date(now.getTime() + STAFF_SETUP_CODE_TTL_MS),
  };
}

/** Upper case, letters and digits only: `abcd efgh-ijkl` = `ABCDEFGHIJKL`. */
export function normalizeStaffSetupCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashStaffSetupCode(input: string): string {
  return sha256(`staff-setup:${normalizeStaffSetupCode(input)}`);
}

/** Whether `input` is the stored code and it hasn't expired. Constant time. */
export function staffSetupCodeMatches(
  stored: { hash: string | null; expiresAt: Date | null },
  input: string | undefined,
  now: Date,
): boolean {
  if (!stored.hash || !stored.expiresAt || !input) return false;
  const ok = safeEqual(hashStaffSetupCode(input), stored.hash);
  return ok && now.getTime() < stored.expiresAt.getTime();
}
