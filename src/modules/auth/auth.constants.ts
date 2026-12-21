export const ACCESS_TOKEN_TTL_SEC = 15 * 60;
export const ACCESS_TOKEN_ISSUER = 'lamba-api';
export const ACCESS_TOKEN_AUDIENCE = 'lamba-app';
// staff token audience: app and staff tokens never work on each other's routes
export const ADMIN_TOKEN_AUDIENCE = 'lamba-admin';
// Staff sessions (block 5.2): 12 hours from sign-in, never extended.
export const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60;

export const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
export const SESSION_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
export const SIGN_IN_MAX_FAILURES = 5;
export const SIGN_IN_LOCK_SEC = 15 * 60;
// failures for one email from every ip together, per hour; then 429 for an hour
export const SIGN_IN_EMAIL_MAX_FAILURES = 20;
export const SIGN_IN_EMAIL_WINDOW_SEC = 60 * 60;
export const CHANGE_PASSWORD_MAX_FAILURES = 5;
export const CHANGE_PASSWORD_LOCK_SEC = 15 * 60;
export const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const RESET_PASSWORD_TTL_MS = 60 * 60 * 1000;
export const FORGOT_PASSWORD_MAX_PER_WINDOW = 3;
export const FORGOT_PASSWORD_WINDOW_SEC = 60 * 60;
export const MAIL_QUEUE_TIMEOUT_MS = 3_000;
// A Google / Apple sign-in confirming a sensitive change must be this fresh (`iat`).
export const REAUTH_MAX_AGE_SEC = 5 * 60;
// Clock skew allowed for a provider token's `iat` in the future.
export const REAUTH_CLOCK_SKEW_SEC = 60;

export const REDIS_KEYS = {
  session: (sid: string) => `session:${sid}`,
  userSessions: (userId: string) => `user-sessions:${userId}`,
  refresh: (hash: string) => `refresh:${hash}`,
  refreshUsed: (hash: string) => `refresh-used:${hash}`,
  // suspended session → userId, so refresh answers 403 ACCOUNT_SUSPENDED
  sessionSuspended: (sid: string) => `session-suspended:${sid}`,
  signInFails: (emailHash: string, ip: string) =>
    `sign-in-fails:${emailHash}:${ip}`,
  // one email's failures across every ip (not matched by the per-ip scan)
  signInEmailFails: (emailHash: string) => `sign-in-email-fails:${emailHash}`,
  forgotPassword: (emailHash: string) => `forgot-password:${emailHash}`,
  changePasswordFails: (userId: string) => `change-password-fails:${userId}`,
} as const;
