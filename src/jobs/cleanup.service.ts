import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

/**
 * Tombstones stored on the server longer ago than this are hard-deleted (docs/backend.md §3).
 * Counted from `tombstonedAt` (server time the delete was stored), never from the phone's time.
 */
export const TOMBSTONE_MAX_AGE_DAYS = 90;

/**
 * Push outbox rows that are done (SENT, SKIPPED or FAILED) are deleted this long after
 * `settledAt` (block 4.3). 30 days covers "I never got that push" questions and a month of
 * delivery stats, while the table stays small (one row per push). Receipts are read within
 * a day, and the inbox items the rows point at are kept (they are the user's).
 */
export const PUSH_OUTBOX_MAX_AGE_DAYS = 30;

/**
 * Invite codes (block 4.5) are deleted once dead (expired, or revoked) for this long: the
 * same 30 days after which a code may be given out again (`INVITE_REUSE_AFTER_MS`), so a
 * purge never frees a code sooner. Counted from `expiresAt`, which a revoke leaves as it was
 * (so a revoked code goes 30 days after the end of its 7, as `issueInvite` reuses it).
 */
export const INVITE_MAX_AGE_DAYS = 30;

/** Rows per DELETE statement: each one is short, so it never holds locks for long. */
export const CLEANUP_BATCH_SIZE = 1000;

/** Batches per table per run (1M rows); anything left goes in tomorrow's run. */
export const CLEANUP_MAX_BATCHES = 1000;

/** Breather between batches so a big backlog doesn't hog the database. */
const PAUSE_BETWEEN_BATCHES_MS = 20;

/** Redis key (under `lamba:`) held while a run is going. */
export const CLEANUP_LOCK_KEY = 'lock:cleanup';
/** Longer than any run should take; the lock frees itself if a worker dies. */
const CLEANUP_LOCK_TTL_MS = 60 * 60 * 1000;

/**
 * Synced tables with `deletedAt`, and the primary key each batch selects by.
 * test/synced-tables.e2e-spec.ts checks this list against every Prisma model
 * that has both `rev` and `deletedAt`, so a new one can't be missed.
 */
export const TOMBSTONE_TABLES = {
  Highlight: ['id'],
  Bookmark: ['id'],
  PrayerPoint: ['userId', 'id'],
  SermonNote: ['userId', 'sermonId'],
  PlanProgress: ['userId', 'planId'],
} as const satisfies Record<string, readonly string[]>;

export type TombstoneTable = keyof typeof TOMBSTONE_TABLES;

export type CleanupResult =
  | { skipped: 'locked' }
  | {
      tombstones: Record<TombstoneTable, number>;
      emailTokens: number;
      pushOutbox: number;
      invites: number;
    };

/**
 * Daily housekeeping (block 3.3):
 * - hard-deletes synced rows whose `tombstonedAt` (the server's time when the
 *   delete was stored) is older than 90 days. Phones have had 90 days to pull
 *   the delete. In the same statement, the highest purged `rev` of each user
 *   is recorded in `SyncPurge`; a phone whose cursor is below it may have
 *   missed a delete and is told to resync (`resync: true` on pull). Deleting
 *   a row doesn't touch any live row's `rev`, so it needs no user sync lock;
 * - deletes expired `EmailToken` rows;
 * - deletes `PushOutbox` rows settled (SENT, SKIPPED, FAILED) over 30 days ago;
 * - deletes `CircleInvite` rows that expired over 30 days ago (revoked ones included).
 *
 * Every delete runs in batches of CLEANUP_BATCH_SIZE rows, each its own short
 * statement, picked with FOR UPDATE SKIP LOCKED so it never waits on (or
 * blocks) a sync push holding the same rows. A Redis lock keeps two runs
 * (e.g. the schedule and a manual run) from overlapping. Logs counts only.
 */
@Injectable()
export class CleanupService {
  private readonly logger = new Logger(CleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async run(now = new Date()): Promise<CleanupResult> {
    const token = randomUUID();
    const locked = await this.redis.client.set(
      CLEANUP_LOCK_KEY,
      token,
      'PX',
      CLEANUP_LOCK_TTL_MS,
      'NX',
    );
    if (locked !== 'OK') {
      this.logger.warn('Cleanup already running elsewhere: skipped');
      return { skipped: 'locked' };
    }

    try {
      const cutoff = new Date(
        now.getTime() - TOMBSTONE_MAX_AGE_DAYS * 24 * 3600 * 1000,
      );
      const tombstones = {} as Record<TombstoneTable, number>;
      for (const [table, keys] of Object.entries(TOMBSTONE_TABLES)) {
        tombstones[table as TombstoneTable] = await this.deleteInBatches(
          table,
          keys,
          'tombstonedAt',
          cutoff,
          now,
        );
      }
      const emailTokens = await this.deleteInBatches(
        'EmailToken',
        ['id'],
        'expiresAt',
        now,
      );
      // settledAt is null while a row waits or is being sent, so those are never picked.
      const pushOutbox = await this.deleteInBatches(
        'PushOutbox',
        ['id'],
        'settledAt',
        new Date(now.getTime() - PUSH_OUTBOX_MAX_AGE_DAYS * 24 * 3600 * 1000),
      );

      const invites = await this.deleteInBatches(
        'CircleInvite',
        ['code'],
        'expiresAt',
        new Date(now.getTime() - INVITE_MAX_AGE_DAYS * 24 * 3600 * 1000),
      );

      const summary = Object.entries(tombstones)
        .map(([t, n]) => `${t}=${n}`)
        .join(' ');
      this.logger.log(
        `Cleanup done: tombstones ${summary}; expired email tokens=${emailTokens}; old push outbox rows=${pushOutbox}; dead invite codes=${invites}`,
      );
      return { tombstones, emailTokens, pushOutbox, invites };
    } finally {
      await this.releaseLock(token);
    }
  }

  /**
   * Deletes rows of `table` where `column < before`, CLEANUP_BATCH_SIZE at a
   * time, until a batch comes back short. With `purgedAt` (synced tables), the
   * same statement records each user's highest deleted `rev` in `SyncPurge`,
   * so a purge is never committed without its record. Table and column names
   * come only from the constants above, never from input.
   */
  private async deleteInBatches(
    table: string,
    keys: readonly string[],
    column: string,
    before: Date,
    purgedAt?: Date,
  ): Promise<number> {
    const t = `"${table}"`;
    const c = `"${column}"`;
    const cols = keys.map((key) => `"${key}"`).join(', ');
    // Every synced table has userId; it is part of some keys already.
    const victimCols = keys.includes('userId') ? cols : `${cols}, "userId"`;
    const sql = purgedAt
      ? `WITH victims AS (` +
        `SELECT ${victimCols}, rev AS purged_rev FROM ${t} WHERE ${c} < $1 ` +
        `LIMIT $2 FOR UPDATE SKIP LOCKED), ` +
        `recorded AS (INSERT INTO "SyncPurge" ("userId", "purgedRev", "purgedAt") ` +
        `SELECT "userId", max(purged_rev), $3 FROM victims GROUP BY "userId" ` +
        `ON CONFLICT ("userId") DO UPDATE SET ` +
        `"purgedRev" = GREATEST("SyncPurge"."purgedRev", EXCLUDED."purgedRev"), ` +
        `"purgedAt" = EXCLUDED."purgedAt") ` +
        `DELETE FROM ${t} USING victims WHERE ` +
        keys.map((key) => `${t}."${key}" = victims."${key}"`).join(' AND ')
      : `DELETE FROM ${t} WHERE (${cols}) IN (` +
        `SELECT ${cols} FROM ${t} WHERE ${c} < $1 ` +
        `LIMIT $2 FOR UPDATE SKIP LOCKED) AND ${c} < $1`;
    const params: unknown[] = purgedAt
      ? [before, CLEANUP_BATCH_SIZE, purgedAt]
      : [before, CLEANUP_BATCH_SIZE];

    let total = 0;
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch++) {
      const deleted = await this.prisma.$executeRawUnsafe(sql, ...params);
      total += deleted;
      if (deleted < CLEANUP_BATCH_SIZE) return total;
      await sleep(PAUSE_BETWEEN_BATCHES_MS);
    }
    this.logger.warn(
      `Cleanup of ${table} stopped after ${CLEANUP_MAX_BATCHES} batches; the rest goes tomorrow`,
    );
    return total;
  }

  /** Deletes the lock only if it is still ours (it may have expired and been retaken). */
  private async releaseLock(token: string): Promise<void> {
    try {
      await this.redis.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        CLEANUP_LOCK_KEY,
        token,
      );
    } catch (err) {
      // It expires on its own; tomorrow's run is far enough away.
      this.logger.warn(
        `Could not release the cleanup lock: ${(err as Error).message}`,
      );
    }
  }
}
