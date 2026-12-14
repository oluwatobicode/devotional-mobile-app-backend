/**
 * The time sync uses for "now" (the user's today, the date window, refusing phone times too far ahead).
 * A provider so tests can pin it; everywhere else it is the real clock.
 */
export const SYNC_CLOCK = Symbol('SYNC_CLOCK');
export type SyncClock = () => Date;
export const systemClock: SyncClock = () => new Date();
