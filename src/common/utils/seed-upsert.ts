import { isDeepStrictEqual } from 'node:util';

/** What a content seed did. */
export interface SeedCounts {
  created: number;
  updated: number;
  unchanged: number;
}

/**
 * Every column in `wanted` already holds that value in `existing` (deep, so jsonb key order is
 * ignored). Seeds skip the write then, so a re-run changes nothing (not even `updatedAt`).
 */
export function sameColumns(
  existing: Record<string, unknown>,
  wanted: Record<string, unknown>,
): boolean {
  return Object.entries(wanted).every(([key, value]) =>
    isDeepStrictEqual(existing[key], value),
  );
}
