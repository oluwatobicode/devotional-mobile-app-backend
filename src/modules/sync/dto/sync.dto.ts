import { z } from 'zod';

// At most this many changes in one push.
export const MAX_CHANGES_PER_PUSH = 500;
// At most this many rows in one pull page.
export const PULL_PAGE_SIZE = 1000;

// only the list is checked here; each change is checked on its own
export const pushBodySchema = z.object({
  changes: z
    .array(z.unknown(), 'Please send a list of changes.')
    .max(
      MAX_CHANGES_PER_PUSH,
      `Please send at most ${MAX_CHANGES_PER_PUSH} changes at a time.`,
    ),
});
export type PushBody = z.output<typeof pushBodySchema>;

// The header that marks a push as the first sign-in upload of the phone's history (block 3.5).
export const SYNC_IMPORT_HEADER = 'x-sync-import';

// x-sync-import: absent or "initial"; anything else is a 400
export const syncImportHeaderSchema = z
  .enum(['initial'], 'X-Sync-Import must be "initial" (or left out).')
  .optional()
  .transform((value) => value === 'initial');

// pull query; full=1 continues a since=0 pull and never gets resync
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
