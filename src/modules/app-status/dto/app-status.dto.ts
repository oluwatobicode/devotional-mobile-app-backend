import { z } from 'zod';
import { PLATFORM } from '../../../types/app-status.types';

// The `AppSetting` row that holds the app status.
export const APP_STATUS_SETTING_KEY = 'app_status';

const platformLinksSchema = z.object({
  storeUrl: z.url().optional(),
  statusUrl: z.url().optional(),
});

// app_status setting; a platform's own storeUrl / statusUrl win over the top level
export const appStatusSettingSchema = z.object({
  minVersion: z
    .string()
    .regex(/^\d+(\.\d+){0,2}$/, 'minVersion must look like "2.0.0".'),
  maintenance: z.boolean(),
  // blank counts as no message, so "" never invalidates the setting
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

// fallback when nothing could be read: no maintenance, no forced update
export const FALLBACK_APP_STATUS: Readonly<AppStatusSetting> = Object.freeze({
  minVersion: '0.0.0',
  maintenance: false,
  message: null,
});

// unknown platform means no platform, not a 400: still hear about maintenance
export const appStatusQuerySchema = z.object({
  platform: z
    .enum([PLATFORM.IOS, PLATFORM.ANDROID])
    .optional()
    .catch(undefined),
});

export type AppStatusQuery = z.output<typeof appStatusQuerySchema>;
