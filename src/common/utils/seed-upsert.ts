import { isDeepStrictEqual } from 'node:util';

// What a content seed did.
export interface SeedCounts {
  created: number;
  updated: number;
  unchanged: number;
  // Changed in the admin panel (`editedAt` set): left as staff left them (block 5.3).
  kept: number;
}

// deep compare so seeds skip writes that change nothing
export function sameColumns(
  existing: Record<string, unknown>,
  wanted: Record<string, unknown>,
): boolean {
  return Object.entries(wanted).every(([key, value]) =>
    isDeepStrictEqual(existing[key], value),
  );
}
