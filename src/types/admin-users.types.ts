import type { CircleChallenge } from './circle.types';
import type { SignInMethod } from './auth.types';
import type {
  EngagementSegment,
  StaffRole,
  Track,
} from '../generated/prisma/enums';

/**
 * Staff panel: users and circles (block 5.4, docs/backend.md §19). Never private
 * content: no prayer, notes, journal, testimony or request text, never a password hash,
 * TOTP secret or token. Times are ISO strings; days are `YYYY-MM-DD`.
 */

/** A row of `GET /v1/admin/users`. */
export interface AdminUserListItem {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  suspendedAt: string | null;
  staffRole: StaffRole | null;
}

/** Someone on the staff, as a row names them (null once their account is deleted). */
export interface AdminActor {
  id: string;
  name: string;
}

/** `GET /v1/admin/users/:id` (audited as `user.view`). */
export interface AdminUserDetail {
  user: AdminUserListItem & {
    emailVerifiedAt: string | null;
    campus: string | null;
    timezone: string;
    updatedAt: string;
    /** When the phone's history was first uploaded (3.5). */
    localImportAt: string | null;
    /** Staff only: two-factor is set up. */
    totpEnabled: boolean;
  };
  signInMethods: SignInMethod[];
  /** Linked Google / Apple accounts (the address the provider last gave). */
  identities: {
    provider: 'google' | 'apple';
    email: string | null;
    linkedAt: string;
  }[];
  /** Set while suspended: when, by whom and why (the reason is staff-only, never shown to the user). */
  suspension: {
    at: string;
    by: AdminActor | null;
    reason: string | null;
  } | null;
  /** The nightly engagement row (5.1); null before the first run after sign-up. */
  engagement: {
    lastActiveOn: string | null;
    segment: EngagementSegment;
    streak: number;
    activeDays30: number;
    tracksUsed: Track[];
    updatedAt: string;
  } | null;
  counts: {
    /** Circles they are in now (closed ones not counted). */
    circles: number;
    ownedCircles: number;
    sessions: { app: number; staff: number };
    pushTokens: number;
    dayTracks: number;
    prayerSessions: number;
    testimonies: number;
    requests: number;
    reportsMade: number;
  };
  /** Circles they are in (closed ones included, marked). */
  circles: {
    id: string;
    name: string;
    type: string;
    role: string;
    badge: string | null;
    joinedAt: string;
    memberCount: number;
    closedAt: string | null;
  }[];
}

/** `POST /v1/admin/users/:id/sign-out-all`. */
export interface AdminSignOutAllResult {
  sessionsEnded: number;
}

/** `POST /v1/admin/users/:id/suspend` and `/unsuspend`. */
export interface AdminSuspensionResult {
  id: string;
  suspendedAt: string | null;
  /** False when it already was (nothing changed but the sessions sweep). */
  changed: boolean;
  /** Suspend only: sessions ended (app and staff). */
  sessionsEnded?: number;
}

/** `PATCH /v1/admin/users/:id/staff-role`. */
export interface AdminStaffRoleResult {
  id: string;
  staffRole: StaffRole | null;
  previousRole: StaffRole | null;
  /**
   * Phase 5 review: when the person is staff now but hasn't turned two-factor on, a new
   * one-time setup code (24 hours) to hand them privately; they need it at their first
   * staff sign-in. Shown only here, once. Null otherwise.
   */
  setupCode: string | null;
  setupCodeExpiresAt: string | null;
}

/** A row of `GET /v1/admin/circles`. */
export interface AdminCircleListItem {
  id: string;
  name: string;
  type: string;
  memberCount: number;
  maxMembers: number;
  owner: AdminActor | null;
  createdAt: string;
  closedAt: string | null;
}

/** `GET /v1/admin/circles/:id` (audited as `circle.view`). No testimony or request text. */
export interface AdminCircleDetail {
  id: string;
  name: string;
  type: string;
  maxMembers: number;
  createdAt: string;
  closedAt: string | null;
  closedReason: string | null;
  closedBy: AdminActor | null;
  challenge: CircleChallenge | null;
  /** The live code, if any (expired ones too, with their end). */
  invite: { code: string; expiresAt: string } | null;
  members: {
    userId: string;
    name: string;
    email: string;
    role: string;
    badge: string | null;
    joinedAt: string;
    suspended: boolean;
  }[];
  counts: {
    members: number;
    formerMembers: number;
    testimonies: number;
    requests: number;
    nudges: number;
    gapCovers: number;
  };
}

/** `POST /v1/admin/circles/:id/close`. */
export interface AdminCircleCloseResult {
  id: string;
  closedAt: string;
  membersNotified: number;
}

/** `POST /v1/admin/circles/:id/transfer`. */
export interface AdminCircleTransferResult {
  id: string;
  ownerId: string;
  previousOwnerId: string | null;
  changed: boolean;
}

/** `DELETE /v1/admin/circles/:id/members/:userId`. */
export interface AdminMemberRemovedResult {
  circleId: string;
  userId: string;
  wasOwner: boolean;
  newOwnerId: string | null;
  /** They were the last member, so the circle was deleted. */
  circleDeleted: boolean;
}
