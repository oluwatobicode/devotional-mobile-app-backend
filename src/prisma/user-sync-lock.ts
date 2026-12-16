// sync lock key; no imports so pure code can use it
export const userSyncLockKey = (userId: string): string => `sync:${userId}`;
