/**
 * Pure merge helpers shared by the sync appliers (backend.md section 3, "Merging rules").
 * Timestamps here come from the phone.
 */

/**
 * A phone clock this far ahead of the server is wrong. A change carrying a time later than
 * now + this is refused (`CLOCK_AHEAD`) rather than clamped: a clamped time depends on when the
 * push arrives, so a retry of the same change would get a later time each time, rewrite the row
 * (moving `rev`) and could beat a genuinely later edit from another phone.
 */
export const MAX_CLOCK_AHEAD_MS = 5 * 60_000;

/** `value` is more than 5 minutes ahead of `now`. */
export function isTooFarAhead(value: Date, now: Date): boolean {
  return value.getTime() - now.getTime() > MAX_CLOCK_AHEAD_MS;
}

/** Any `Date` anywhere in a parsed change is more than 5 minutes ahead of `now`. */
export function hasTimeTooFarAhead(value: unknown, now: Date): boolean {
  if (value instanceof Date) return isTooFarAhead(value, now);
  if (Array.isArray(value)) {
    return value.some((item: unknown) => hasTimeTooFarAhead(item, now));
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some((v: unknown) =>
      hasTimeTooFarAhead(v, now),
    );
  }
  return false;
}

/** A row's state for latest-edit-wins: when it last changed, and whether it is deleted. */
export interface Versioned {
  at: Date;
  deleted: boolean;
}

/**
 * Latest edit wins, per row. The incoming edit replaces the stored one when it is newer.
 * On a tie a delete beats a live row (a tombstone is never undone by an edit from the same
 * moment), and anything else changes nothing, so sending the same edit twice is harmless.
 */
export function incomingWins(incoming: Versioned, current: Versioned): boolean {
  const diff = incoming.at.getTime() - current.at.getTime();
  if (diff !== 0) return diff > 0;
  return incoming.deleted && !current.deleted;
}

/** The earlier of two optional times (add-only "first seen" fields). */
export function earliest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

/** The later of two optional times. */
export function latest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/** Same instant (or both missing). */
export function sameTime(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}
