import { z } from 'zod';
import { isLocalDate } from '../../../../common/utils/dates';
import { challengeSchema } from '../../../challenges/dto/challenge.dto';

/**
 * `POST /v1/admin/challenges`: the app's challenge shape (same rules as the seed file). A new
 * challenge goes to the end of the list.
 */
export const adminChallengeCreateSchema = challengeSchema;
export type AdminChallengeCreate = z.output<typeof adminChallengeCreateSchema>;

/**
 * `PATCH /v1/admin/challenges/:id`: any field but the id. `minutes: null` clears it. Changing
 * `kind` changes which track counts (boards), so it is refused while circles use the challenge.
 */
export const adminChallengePatchSchema = challengeSchema
  .omit({ id: true })
  .extend({ minutes: z.number().int().min(1).nullable().optional() })
  .partial()
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Nothing to change.',
  });
export type AdminChallengePatch = z.output<typeof adminChallengePatchSchema>;

const day = z.string().refine(isLocalDate, 'Please send dates as YYYY-MM-DD.');

/**
 * `POST /v1/admin/challenges/:id/feature`: "This week" from `from` to `to` (local days,
 * inclusive). `DELETE …/feature` clears it.
 */
export const adminChallengeFeatureSchema = z
  .object({ from: day, to: day })
  .strict()
  .refine((b) => b.to >= b.from, {
    message: 'The end date comes before the start date.',
  })
  .refine((b) => (Date.parse(b.to) - Date.parse(b.from)) / 86_400_000 <= 366, {
    message: 'Feature a challenge for at most a year.',
  });
export type AdminChallengeFeature = z.output<
  typeof adminChallengeFeatureSchema
>;
