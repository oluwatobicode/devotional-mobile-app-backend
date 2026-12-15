/**
 * The advisory-lock key of a user's sync lock (`pg_advisory_xact_lock(hashtext(key))`), taken by
 * `PrismaService.withUserSyncLock` and by anything that takes the lock inside a transaction it
 * didn't open (e.g. `notify`, which runs in its caller's transaction). No imports, so pure code
 * (sync appliers and their unit tests) can use it without loading the env.
 */
export const userSyncLockKey = (userId: string): string => `sync:${userId}`;
