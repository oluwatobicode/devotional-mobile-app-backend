// pure merge helpers for sync appliers; times come from the phone

// refuse (not clamp) times past now + 5 min: a clamp breaks retry idempotency
export const MAX_CLOCK_AHEAD_MS = 5 * 60_000;

// `value` is more than 5 minutes ahead of `now`.
export function isTooFarAhead(value: Date, now: Date): boolean {
  return value.getTime() - now.getTime() > MAX_CLOCK_AHEAD_MS;
}

// Any `Date` anywhere in a parsed change is more than 5 minutes ahead of `now`.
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

// A row's state for latest-edit-wins: when it last changed, and whether it is deleted.
export interface Versioned {
  at: Date;
  deleted: boolean;
}

// latest edit wins; on a tie a delete beats a live row, else no change
export function incomingWins(incoming: Versioned, current: Versioned): boolean {
  const diff = incoming.at.getTime() - current.at.getTime();
  if (diff !== 0) return diff > 0;
  return incoming.deleted && !current.deleted;
}

// The earlier of two optional times (add-only "first seen" fields).
export function earliest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

// The later of two optional times.
export function latest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

// Same instant (or both missing).
export function sameTime(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}
