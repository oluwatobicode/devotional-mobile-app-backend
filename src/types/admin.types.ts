import type { StaffRole } from '../generated/prisma/enums';

/** A staff member as the admin panel shows them. */
export interface StaffUser {
  id: string;
  name: string;
  email: string;
  role: StaffRole;
}

/**
 * `POST /v1/admin/auth/sign-in`: the password was right; the next step is a
 * code from the authenticator app, sent with `ticket` to `/admin/auth/totp`.
 * `totp-setup` (first sign-in): add `secret` / `otpauthUri` (as a QR code)
 * to the app first; the first code, sent with the one-time `setupCode` a super
 * admin handed over (`npm run admin:create`), confirms it and turns two-factor on.
 */
export type AdminSignInStep =
  | { step: 'totp'; ticket: string; expiresIn: number }
  | {
      step: 'totp-setup';
      ticket: string;
      expiresIn: number;
      /** Base32, for typing into the app by hand. */
      secret: string;
      otpauthUri: string;
    };

/** `POST /v1/admin/auth/totp`: a 12-hour staff session. No refresh token. */
export interface AdminSession {
  staff: StaffUser;
  accessToken: string;
  /** Seconds until the token and session end (12 hours at sign-in). */
  expiresIn: number;
  /** ISO time the session ends. */
  expiresAt: string;
}

/** `GET /v1/admin/me`. */
export interface AdminMe {
  staff: StaffUser;
  /** ISO time two-factor was turned on. */
  totpEnabledAt: string | null;
  session: { expiresAt: string | null };
}

/** A row of `GET /v1/admin/audit` (super admins). */
export interface AdminAuditEntry {
  id: string;
  /** ISO time. */
  at: string;
  actorType: 'STAFF' | 'ORG_ADMIN' | 'SYSTEM';
  /** Null for the system, or once the actor's account is deleted. */
  actorId: string | null;
  /** Name and email while the actor's account exists. */
  actor: { id: string; name: string; email: string } | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  /** The safe summary written with the row (ids, counts, field names). */
  meta: unknown;
  ip: string | null;
}
