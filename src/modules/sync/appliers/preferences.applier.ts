import { z } from 'zod';
import {
  type Preferences,
  type Prisma,
  QuietTime,
} from '../../../generated/prisma/client';
import { defaultPreferences } from '../../auth/new-user';
import {
  TRACK_FROM_DB,
  TRACK_TO_DB,
  timeField,
  trackField,
} from '../dto/fields';
import { incomingWins } from '../merge';
import { APPLIED, type SyncApplier, iso, registerApplier } from './applier';

const QUIET_TIMES = ['morning', 'afternoon', 'evening'] as const;
type QuietTimeId = (typeof QUIET_TIMES)[number];
const QUIET_TIME_TO_DB: Record<QuietTimeId, QuietTime> = {
  morning: QuietTime.MORNING,
  afternoon: QuietTime.AFTERNOON,
  evening: QuietTime.EVENING,
};
const QUIET_TIME_FROM_DB: Record<QuietTime, QuietTimeId> = {
  MORNING: 'morning',
  AFTERNOON: 'afternoon',
  EVENING: 'evening',
};

/** The app's `PrayerSettings` (stores/prayer.ts). */
const prayerSettingsField = z.object({
  minutes: z.number().int().min(1).max(1440),
  splitRounds: z.boolean(),
  gentleBell: z.boolean(),
  keepScreenOn: z.boolean(),
});

/**
 * The user's settings, one row, gathered from the app's small stores:
 *
 * ```
 * { tracks, quietTime }                       preferences
 * { theme, avatar, notifications }            settings
 * { wearing }                                 wardrobe
 * { prayerSettings }                          prayer.settings
 * { askedNotifications, offeredWidget }       milestones
 * personalWordOptIn                           (server only, for word of the day)
 * updatedAt                                   when any of these last changed
 * ```
 *
 * Every field but `updatedAt` is optional: only the ones sent change. One row per user; the
 * latest `updatedAt` wins (the whole change, so an older edit never overwrites a newer one,
 * even of another field). `tracks` is the daily plan that streaks count.
 */
export const preferencesChangeSchema = z.object({
  type: z.literal('preferences'),
  op: z.literal('upsert'),
  data: z.object({
    tracks: z
      .array(trackField)
      .max(3)
      .transform((t) => [...new Set(t)])
      .optional(),
    quietTime: z.enum(QUIET_TIMES).optional(),
    theme: z.enum(['system', 'light', 'dark']).optional(),
    avatar: z.enum(['lamb', 'initials']).optional(),
    /** What Lamb is wearing: at most one item each for head, face and neck. */
    wearing: z
      .array(z.string().regex(/^[a-z0-9-]{1,40}$/))
      .max(3)
      .optional(),
    prayerSettings: prayerSettingsField.optional(),
    notifications: z
      .object({
        dailyReminder: z.boolean().optional(),
        streakAlerts: z.boolean().optional(),
        circleActivity: z.boolean().optional(),
        /** Messages from churches the user joined (not in the app yet). */
        church: z.boolean().optional(),
        /** News from the Lamba team: staff campaigns (5.6). Not in the app yet; default on. */
        announcements: z.boolean().optional(),
      })
      .optional(),
    askedNotifications: z.boolean().optional(),
    offeredWidget: z.boolean().optional(),
    personalWordOptIn: z.boolean().optional(),
    updatedAt: timeField,
  }),
});
export type PreferencesChange = z.output<typeof preferencesChangeSchema>;

/** The columns a change sets (only the fields it sent). */
function columns(
  data: PreferencesChange['data'],
): Prisma.PreferencesUpdateInput {
  const n = data.notifications;
  const set: Prisma.PreferencesUpdateInput = {
    tracks: data.tracks?.map((t) => TRACK_TO_DB[t]),
    quietTime: data.quietTime && QUIET_TIME_TO_DB[data.quietTime],
    theme: data.theme,
    avatar: data.avatar,
    wardrobe: data.wearing,
    prayerSettings: data.prayerSettings,
    notifyDailyReminder: n?.dailyReminder,
    notifyStreakAlerts: n?.streakAlerts,
    notifyCircles: n?.circleActivity,
    notifyChurch: n?.church,
    notifyAnnouncements: n?.announcements,
    askedNotifications: data.askedNotifications,
    offeredWidget: data.offeredWidget,
    personalWordOptIn: data.personalWordOptIn,
    updatedAt: data.updatedAt,
  };
  return Object.fromEntries(
    Object.entries(set).filter(([, v]) => v !== undefined),
  );
}

export const preferencesApplier: SyncApplier<PreferencesChange> = {
  type: 'preferences',
  table: 'Preferences',
  schema: preferencesChangeSchema,
  key: () => 'preferences',

  async apply({ tx, userId }, { data }) {
    const existing = await tx.preferences.findUnique({
      where: { userId },
      select: { updatedAt: true },
    });
    if (!existing) {
      await tx.preferences.create({
        data: {
          ...defaultPreferences(),
          ...(columns(data) as Prisma.PreferencesCreateWithoutUserInput),
          user: { connect: { id: userId } },
        },
      });
      return APPLIED;
    }
    if (
      incomingWins(
        { at: data.updatedAt, deleted: false },
        { at: existing.updatedAt, deleted: false },
      )
    ) {
      await tx.preferences.update({ where: { userId }, data: columns(data) });
    }
    return APPLIED;
  },

  async load(tx, userId, revs) {
    const rows = await tx.preferences.findMany({
      where: { userId, rev: { in: revs } },
    });
    return rows.map((row) => ({
      rev: row.rev,
      change: {
        type: 'preferences',
        op: 'upsert',
        data: toWire(row),
      },
    }));
  },
};

function toWire(row: Preferences): Record<string, unknown> {
  return {
    tracks: row.tracks.map((t) => TRACK_FROM_DB[t]),
    quietTime: QUIET_TIME_FROM_DB[row.quietTime],
    theme: row.theme,
    avatar: row.avatar,
    wearing: row.wardrobe,
    prayerSettings: row.prayerSettings,
    notifications: {
      dailyReminder: row.notifyDailyReminder,
      streakAlerts: row.notifyStreakAlerts,
      circleActivity: row.notifyCircles,
      church: row.notifyChurch,
      announcements: row.notifyAnnouncements,
    },
    askedNotifications: row.askedNotifications,
    offeredWidget: row.offeredWidget,
    personalWordOptIn: row.personalWordOptIn,
    updatedAt: iso(row.updatedAt),
  };
}

export const preferences = registerApplier(preferencesApplier);
