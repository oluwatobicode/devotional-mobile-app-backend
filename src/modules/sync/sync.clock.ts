// sync's "now", a provider so tests can pin it
export const SYNC_CLOCK = Symbol('SYNC_CLOCK');
export type SyncClock = () => Date;
export const systemClock: SyncClock = () => new Date();
