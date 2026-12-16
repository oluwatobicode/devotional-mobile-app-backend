/** How long the step between password and code may take (setup includes scanning a QR code). */
export const ADMIN_SIGN_IN_TICKET_TTL_SEC = 10 * 60;
/** Wrong codes per staff member before a pause (counted before checking, as for passwords). */
export const TOTP_MAX_FAILURES = 5;
export const TOTP_LOCK_SEC = 15 * 60;
/** How long the last used step is remembered: past the end of the ±1 step window. */
export const TOTP_USED_STEP_TTL_SEC = 5 * 60;
/** Shown in authenticator apps. */
export const TOTP_ISSUER = 'Lamba Admin';
/** Encryption context of `User.totpSecretEnc`. Never rename without migrating. */
export const TOTP_SECRET_CONTEXT = 'user.totpSecret';

export const ADMIN_REDIS_KEYS = {
  /** `admin-sign-in:{sha256(ticket)}` → `{ userId }`. */
  signInTicket: (hash: string) => `admin-sign-in:${hash}`,
  totpFails: (userId: string) => `admin-totp-fails:${userId}`,
  /** The last TOTP step this staff member used (replay protection). */
  totpLastStep: (userId: string) => `admin-totp-step:${userId}`,
} as const;
