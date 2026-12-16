import { z } from 'zod';
import { isLocalDate } from '../../../../common/utils/dates';
import { challengeSchema } from '../../../challenges/dto/challenge.dto';

// create a challenge; goes to the end of the list
export const adminChallengeCreateSchema = challengeSchema;
export type AdminChallengeCreate = z.output<typeof adminChallengeCreateSchema>;

// edit a challenge; kind change refused while circles use it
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

// feature a challenge from..to (inclusive local days)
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
