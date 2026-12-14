import { z } from 'zod';
import { PLATFORM } from '../../../types/app-status.types';

/** The `AppSetting` row that holds the app status. */
export const APP_STATUS_SETTING_KEY = 'app_status';

const platformLinksSchema = z.object({
  storeUrl: z.url().optional(),
  statusUrl: z.url().optional(),
});

/**
 * The value stored in `AppSetting` `app_status`. Written by the seed and,
 * later, the admin panel (`PUT /v1/admin/settings/app_status`).
 *
 *   {
 *     "minVersion": "2.0.0",
 *     "maintenance": false,
 *     "message": null,
 *     "statusUrl": "https://status.example.com",
 *     "ios": { "storeUrl": "https://apps.apple.com/app/id0000000000" },
 *     "android": { "storeUrl": "https://play.google.com/store/apps/details?id=…" }
 *   }
 *
 * `statusUrl` at the top level is for every platform; a platform's own
 * `storeUrl` / `statusUrl` win when the app sends `?platform=`.
 */
export const appStatusSettingSchema = z.object({
  minVersion: z
    .string()
    .regex(/^\d+(\.\d+){0,2}$/, 'minVersion must look like "2.0.0".'),
  maintenance: z.boolean(),
  // Blank counts as no message (the app shows its own line), so a stray ""
  // never invalidates the setting and silently turns maintenance off.
  message: z
    .string()
    .trim()
    .transform((v) => v || null)
    .nullable()
    .default(null),
  statusUrl: z.url().optional(),
  ios: platformLinksSchema.optional(),
  android: platformLinksSchema.optional(),
});

export type AppStatusSetting = z.output<typeof appStatusSettingSchema>;

/**
 * Served when neither Postgres nor Redis can be read and this instance has
 * never read a value, and written by the seed. Never blocks anyone: no
 * maintenance, no forced update.
 */
export const FALLBACK_APP_STATUS: Readonly<AppStatusSetting> = Object.freeze({
  minVersion: '0.0.0',
  maintenance: false,
  message: null,
});

/**
 * `?platform=ios|android`. Anything else is treated as "no platform" rather
 * than a 400: an unknown client must still hear about maintenance.
 */
export const appStatusQuerySchema = z.object({
  platform: z
    .enum([PLATFORM.IOS, PLATFORM.ANDROID])
    .optional()
    .catch(undefined),
});

export type AppStatusQuery = z.output<typeof appStatusQuerySchema>;
