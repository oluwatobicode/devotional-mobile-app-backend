import { randomUUID } from 'node:crypto';
import type { CryptoService } from '../../common/crypto/crypto.service';
import { DEFAULT_TIMEZONE, normalizeTimeZone } from '../../common/utils/dates';
import type { Prisma } from '../../generated/prisma/client';

/**
 * Preferences.updatedAt for defaults nobody has edited: the start of time, so the
 * phone's own preferences (pushed with the time they were last changed) always win
 * the latest-edit-wins merge in sync, however long before sign-up they were set.
 */
export const DEFAULT_PREFERENCES_UPDATED_AT = new Date(0);

/** A new user's Preferences row (the app's defaults). */
export function defaultPreferences(
  now: Date = DEFAULT_PREFERENCES_UPDATED_AT,
): Prisma.PreferencesCreateWithoutUserInput {
  return {
    tracks: ['BIBLE', 'PRAYER'],
    quietTime: 'MORNING',
    theme: 'system',
    avatar: 'lamb',
    wardrobe: [],
    prayerSettings: {
      minutes: 15,
      splitRounds: false,
      gentleBell: true,
      keepScreenOn: true,
    },
    notifyDailyReminder: true,
    notifyStreakAlerts: true,
    notifyCircles: false,
    notifyAnnouncements: true,
    updatedAt: now,
  };
}

export interface NewUserInput {
  email: string;
  name: string;
  /** Null for accounts made with Google or Apple. */
  passwordHash: string | null;
  /** Set when the email is already known to be verified (Google, Apple). */
  emailVerifiedAt?: Date | null;
  /** From the phone; unknown or missing → Africa/Lagos. */
  timezone?: string;
}

/**
 * Everything a new User row needs, in one nested write (one transaction):
 * its id, a data key wrapped for that id, and default Preferences. Shared by every way of
 * creating an account so they can't drift apart.
 */
export function newUserData(
  crypto: CryptoService,
  input: NewUserInput,
): Prisma.UserCreateInput & { id: string } {
  // Chosen here, not by the database: the data key's wrapping is bound to it.
  const id = randomUUID();
  const { wrapped } = crypto.createUserKey(id);
  return {
    id,
    email: input.email,
    name: input.name,
    passwordHash: input.passwordHash,
    emailVerifiedAt: input.emailVerifiedAt ?? null,
    timezone: normalizeTimeZone(input.timezone) ?? DEFAULT_TIMEZONE,
    dekWrapped: Uint8Array.from(wrapped),
    preferences: { create: defaultPreferences() },
  };
}
