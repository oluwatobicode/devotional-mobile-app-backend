import { z } from 'zod';
import { isLocalDate } from '../../../common/utils/dates';

/** `GET /v1/sermons/today?date=YYYY-MM-DD`: the phone's local day (optional). */
export const todayQuerySchema = z.object({
  date: z
    .string()
    .refine(isLocalDate, 'Please send the date as YYYY-MM-DD.')
    .optional(),
});

export type TodayQuery = z.infer<typeof todayQuerySchema>;
