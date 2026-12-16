import { z } from 'zod';
import { isLocalDate } from '../../../../common/utils/dates';
import { TOPIC_IDS, type TopicId } from '../../../../types/sermon.types';
import {
  booleanQuery,
  limitField,
  searchField,
  timeIdCursor,
} from '../admin-page';

/**
 * `GET /v1/admin/sermons`: newest first. `q` searches the title, raw title, preacher and series
 * (case-insensitive). Filters combine.
 */
export const adminSermonListSchema = z.object({
  q: searchField,
  /** A topic, or `none` for sermons without one. */
  topic: z.enum(['none', ...TOPIC_IDS]).optional(),
  hidden: booleanQuery.optional(),
  /** true: left the playlist; false: still in it. */
  removed: booleanQuery.optional(),
  embeddable: booleanQuery.optional(),
  cursor: timeIdCursor,
  limit: limitField,
});
export type AdminSermonListQuery = z.output<typeof adminSermonListSchema>;

const FIELDS_THE_SYNC_CAN_FILL = ['topic', 'preacher', 'series'] as const;

const optionalText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label} can be up to ${max} characters.`)
    .transform((v) => v || null)
    .nullable()
    .optional();

/**
 * `PATCH /v1/admin/sermons/:id`. A field sent here is the staff's from then on (`…Source =
 * ADMIN`), and the sync never overwrites it; `null` clears it (and keeps it cleared). `series` and
 * `part` go together. `auto` hands fields back to the sync (the next run fills them in).
 */
export const adminSermonPatchSchema = z
  .object({
    topic: z
      .enum(TOPIC_IDS as [TopicId, ...TopicId[]], {
        message: `Pick a topic: ${TOPIC_IDS.join(', ')}.`,
      })
      .nullable()
      .optional(),
    preacher: optionalText(120, 'The preacher'),
    series: optionalText(120, 'The series'),
    part: z.number().int().min(1).max(999).nullable().optional(),
    hidden: z.boolean().optional(),
    auto: z.array(z.enum(FIELDS_THE_SYNC_CAN_FILL)).max(3).optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Nothing to change.',
  })
  .refine(
    (b) =>
      !b.auto?.some(
        (f) => b[f] !== undefined || (f === 'series' && b.part !== undefined),
      ),
    { message: 'A field can’t be both set and handed back to the sync.' },
  );
export type AdminSermonPatch = z.output<typeof adminSermonPatchSchema>;

/** `GET /v1/admin/sermon-sync-runs`: newest first. */
export const adminSyncRunListSchema = z.object({
  cursor: timeIdCursor,
  limit: limitField,
});
export type AdminSyncRunListQuery = z.output<typeof adminSyncRunListSchema>;

/**
 * `PUT /v1/admin/settings/today_sermon`. With `date` (the local day, YYYY-MM-DD) the pick holds
 * only that day; without it, until cleared (`DELETE`).
 */
export const todaySermonPutSchema = z
  .object({
    sermonId: z.string().trim().min(1).max(64),
    date: z
      .string()
      .refine(isLocalDate, 'Please send the date as YYYY-MM-DD.')
      .nullable()
      .optional(),
  })
  .strict();
export type TodaySermonPut = z.output<typeof todaySermonPutSchema>;
