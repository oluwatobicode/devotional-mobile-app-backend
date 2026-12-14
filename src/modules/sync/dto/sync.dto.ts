import { z } from 'zod';

/** At most this many changes in one push. */
export const MAX_CHANGES_PER_PUSH = 500;
/** At most this many rows in one pull page. */
export const PULL_PAGE_SIZE = 1000;

/**
 * POST /v1/sync/push. Only the list is checked here: each change is checked on its own
 * (its type's schema), so one bad change is refused without failing the others.
 */
export const pushBodySchema = z.object({
  changes: z
    .array(z.unknown(), 'Please send a list of changes.')
    .max(
      MAX_CHANGES_PER_PUSH,
      `Please send at most ${MAX_CHANGES_PER_PUSH} changes at a time.`,
    ),
});
export type PushBody = z.output<typeof pushBodySchema>;

/** The header that marks a push as the first sign-in upload of the phone's history (block 3.5). */
export const SYNC_IMPORT_HEADER = 'x-sync-import';

/**
 * `X-Sync-Import`: absent for a normal push, `initial` for the first sign-in upload. Any other
 * value is a 400, so a typo can't silently turn an upload into a normal push (whose 3-day window
 * would refuse most of it) or the other way round.
 */
export const syncImportHeaderSchema = z
  .enum(['initial'], 'X-Sync-Import must be "initial" (or left out).')
  .optional()
  .transform((value) => value === 'initial');

/**
 * GET /v1/sync/pull?since=<rev>&limit=<n>&full=1. `since` is the last `rev` the phone has
 * (0 = everything). `full=1` marks a page that continues a pull the phone started at `since=0`
 * (a fresh install or a resync): such a cursor is never answered with `resync`, since the
 * phone is already downloading everything.
 */
export const pullQuerySchema = z.object({
  since: z
    .string()
    .regex(/^\d{1,19}$/, 'since must be a rev number.')
    .default('0')
    .transform((s) => BigInt(s))
    .refine(
      (n) => n <= 9_223_372_036_854_775_807n,
      'since must be a rev number.',
    ),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PULL_PAGE_SIZE)
    .default(PULL_PAGE_SIZE),
  full: z
    .enum(['1'], 'full must be 1 (or left out).')
    .optional()
    .transform((value) => value === '1'),
});
export type PullQuery = z.output<typeof pullQuerySchema>;
