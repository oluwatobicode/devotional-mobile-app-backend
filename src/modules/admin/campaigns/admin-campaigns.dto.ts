import { z } from 'zod';
import {
  CampaignStatus,
  EngagementSegment,
  Platform,
} from '../../../generated/prisma/enums';
import { limitField, timeIdCursor } from '../content/admin-page';
import { CAMPAIGN_CHANNELS, isAllowedCampaignLink } from './campaign-rules';

/** Push titles are cut by phones around here; the inbox shows one line. */
export const CAMPAIGN_TITLE_MAX = 65;
/** Long enough for a few sentences; phones show about two lines of a push. */
export const CAMPAIGN_BODY_MAX = 240;
/** Schedule at most this far ahead. */
export const CAMPAIGN_SCHEDULE_MAX_DAYS = 90;

/** No control characters (a push shows them raw); new lines allowed in the body. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/;

const text = (what: string, max: number, newLines: boolean) =>
  z
    .string(`Please add a ${what}.`)
    .trim()
    .min(1, `Please add a ${what}.`)
    .max(max, `Keep the ${what} to ${max} characters.`)
    .refine(
      (s) => !CONTROL.test(s) && (newLines || !s.includes('\n')),
      `The ${what} has characters a phone can’t show.`,
    );

const deepLink = z
  .string()
  .trim()
  .max(200)
  .refine(
    isAllowedCampaignLink,
    'That link isn’t a screen in the app a message can open.',
  )
  .nullable();

const audienceSchema = z
  .object({
    segments: z
      .array(
        z.enum(EngagementSegment, {
          error: 'Segments are NEW, ACTIVE, SLIPPING, INACTIVE or LAPSED.',
        }),
      )
      .max(5)
      .transform((s) => [...new Set(s)])
      .default([]),
    platforms: z
      .array(z.enum(Platform, { error: 'Platforms are IOS or ANDROID.' }))
      .max(2)
      .transform((s) => [...new Set(s)])
      .default([]),
    includeStaff: z.boolean().default(false),
    /** Staff accounts only: a test send (content editors may send it themselves). */
    staffOnly: z.boolean().default(false),
  })
  .strict();

const channel = z.enum(CAMPAIGN_CHANNELS, {
  error: 'Channel is PUSH, INBOX or PUSH_AND_INBOX.',
});

/** `POST /v1/admin/campaigns`: a new draft. */
export const createCampaignSchema = z
  .object({
    title: text('title', CAMPAIGN_TITLE_MAX, false),
    body: text('message', CAMPAIGN_BODY_MAX, true),
    channel,
    deepLink: deepLink.default(null),
    audience: audienceSchema.default({
      segments: [],
      platforms: [],
      includeStaff: false,
      staffOnly: false,
    }),
  })
  .strict();
export type CreateCampaign = z.output<typeof createCampaignSchema>;

/** `PATCH /v1/admin/campaigns/:id`: any field of a draft (or a scheduled one). */
export const updateCampaignSchema = z
  .object({
    title: text('title', CAMPAIGN_TITLE_MAX, false),
    body: text('message', CAMPAIGN_BODY_MAX, true),
    channel,
    deepLink,
    audience: audienceSchema,
  })
  .partial()
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Nothing to change.',
  });
export type UpdateCampaign = z.output<typeof updateCampaignSchema>;

/** `POST /v1/admin/campaigns/audience`: count an audience before saving. */
export const previewAudienceSchema = z
  .object({ audience: audienceSchema, channel: channel.optional() })
  .strict();
export type PreviewAudience = z.output<typeof previewAudienceSchema>;

/** `POST /v1/admin/campaigns/:id/schedule { at }`: a time in the future (checked by the service). */
export const scheduleCampaignSchema = z
  .object({
    at: z.iso
      .datetime({ offset: true, error: 'Send the time as an ISO date-time.' })
      .transform((s) => new Date(s)),
  })
  .strict();
export type ScheduleCampaign = z.output<typeof scheduleCampaignSchema>;

/** `GET /v1/admin/campaigns?status=&cursor=&limit=`. */
export const listCampaignsQuerySchema = z.object({
  status: z
    .enum(CampaignStatus, {
      error: 'Status is DRAFT, SCHEDULED, SENDING, SENT or CANCELLED.',
    })
    .optional(),
  cursor: timeIdCursor,
  limit: limitField,
});
export type ListCampaignsQuery = z.output<typeof listCampaignsQuerySchema>;
