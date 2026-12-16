import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma, Sermon } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  buildSermonRows,
  type SermonRow,
  type SkipReason,
} from './sermon-sync.rules';
import { YoutubeProvider } from './youtube.provider';

export type SyncResult =
  | {
      status: 'ok';
      runId: string;
      added: number;
      updated: number;
      removed: number;
      unchanged: number;
      /** Playlist entries left out: deleted / private / live / Shorts. */
      skipped: Record<SkipReason | 'deleted', number>;
    }
  | { status: 'skipped'; reason: 'not-configured' | 'already-running' };

const LOCK_KEY = 'sermon-sync:lock';
const LOCK_TTL_SECONDS = 15 * 60;
const MAX_ERROR_LENGTH = 500;

/**
 * YouTube playlist → `Sermon` rows (docs/backend.md §10):
 *
 * 1–2. Page through the playlist, then fetch the videos 50 at a time.
 * 3.   Skip private, deleted, live and Shorts (under 60 s, or #shorts and
 *      3 minutes or shorter).
 * 4.   Clean the title, work out series / part, guess the topic, except
 *      for what an admin set (`topicSource` / `preacherSource` /
 *      `seriesSource = ADMIN`; series and part go together).
 * 5.   Upsert by video id, writing only rows that changed.
 * 6.   Sermons no longer in the playlist get `removedAt`; one that comes
 *      back has it cleared.
 * 7.   Non-embeddable videos are kept with `embeddable = false`.
 * 8.   A `SermonSyncRun` row records the counts or the error.
 *
 * Safe to run twice: a Redis lock stops overlapping runs and the writes are
 * idempotent. Never touches `hidden` (admin only).
 */
@Injectable()
export class SermonSyncService {
  private readonly logger = new Logger(SermonSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly youtube: YoutubeProvider,
  ) {}

  async run(): Promise<SyncResult> {
    const playlistId = this.youtube.playlistId;
    if (!this.youtube.isConfigured() || !playlistId) {
      this.logger.warn(
        'Sermon sync skipped: YOUTUBE_API_KEY or YOUTUBE_PLAYLIST_ID is not set',
      );
      return { status: 'skipped', reason: 'not-configured' };
    }

    const token = randomUUID();
    // Fails safe: if Redis can't be reached the lock can't be taken, so the
    // sync does not run; the error fails the job and BullMQ retries it later.
    let locked: string | null;
    try {
      locked = await this.redis.client.set(
        LOCK_KEY,
        token,
        'EX',
        LOCK_TTL_SECONDS,
        'NX',
      );
    } catch (err) {
      throw new Error(
        `Sermon sync not run: could not take the lock (${describe(err)})`,
      );
    }
    if (!locked) {
      this.logger.warn('Sermon sync skipped: another run is in progress');
      return { status: 'skipped', reason: 'already-running' };
    }

    // Everything after taking the lock is inside try/finally: if creating the
    // run row fails (database blip), the lock must still be released, or every
    // retry for the next 15 minutes would "succeed" as already-running.
    try {
      const run = await this.prisma.sermonSyncRun.create({ data: {} });
      try {
        const result = await this.sync(playlistId, run.id);
        this.logger.log(
          `Sermon sync done: ${result.added} added, ${result.updated} updated, ` +
            `${result.removed} removed, ${result.unchanged} unchanged`,
        );
        return result;
      } catch (err) {
        const message = describe(err).slice(0, MAX_ERROR_LENGTH);
        this.logger.error(`Sermon sync failed: ${message}`);
        await this.prisma.sermonSyncRun
          .update({
            where: { id: run.id },
            data: { finishedAt: new Date(), error: message },
          })
          .catch((e: unknown) =>
            this.logger.error(
              `Could not record the failed run: ${(e as Error).message}`,
            ),
          );
        throw err;
      }
    } finally {
      await this.releaseLock(token);
    }
  }

  /** Never throws: if Redis is unreachable the lock just expires (TTL). */
  private async releaseLock(token: string): Promise<void> {
    try {
      if ((await this.redis.client.get(LOCK_KEY)) === token) {
        await this.redis.client.del(LOCK_KEY);
      }
    } catch (err) {
      this.logger.warn(
        `Could not release the sync lock; it expires in ${LOCK_TTL_SECONDS} s: ${describe(err)}`,
      );
    }
  }

  private async sync(
    playlistId: string,
    runId: string,
  ): Promise<Extract<SyncResult, { status: 'ok' }>> {
    // Steps 1–2
    const items = await this.youtube.listPlaylistItems(playlistId);
    const ids = [...new Set(items.map((i) => i.videoId))];
    const videos = await this.youtube.getVideos(ids);

    const existing = await this.prisma.sermon.findMany({
      where: { orgId: null },
    });
    const byId = new Map(existing.map((s) => [s.id, s]));

    // Steps 3–4, 7. Deleted (and others' private) videos are missing from videos.list.
    // Hidden sermons don't count towards a series (the app never sees them).
    const { rows, skipped } = buildSermonRows(videos, {
      hiddenIds: new Set(existing.filter((s) => s.hidden).map((s) => s.id)),
    });
    const deleted = ids.length - videos.length;

    if (rows.length === 0 && existing.some((s) => !s.removedAt)) {
      throw new Error(
        'The playlist returned no sermons; nothing was changed. Check YOUTUBE_PLAYLIST_ID.',
      );
    }

    // Step 5
    const writes: Prisma.PrismaPromise<unknown>[] = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    for (const row of rows) {
      const current = byId.get(row.id);
      if (!current) {
        writes.push(this.prisma.sermon.create({ data: row }));
        added++;
        continue;
      }
      const data = changedFields(current, row);
      if (data) {
        writes.push(this.prisma.sermon.update({ where: { id: row.id }, data }));
        updated++;
      } else {
        unchanged++;
      }
    }

    // Step 6
    const now = new Date();
    const keep = new Set(rows.map((r) => r.id));
    const toRemove = existing
      .filter((s) => !s.removedAt && !keep.has(s.id))
      .map((s) => s.id);
    if (toRemove.length > 0) {
      writes.push(
        this.prisma.sermon.updateMany({
          where: { id: { in: toRemove } },
          data: { removedAt: now },
        }),
      );
    }

    // Step 8
    const counts = { added, updated, removed: toRemove.length };
    writes.push(
      this.prisma.sermonSyncRun.update({
        where: { id: runId },
        data: { ...counts, finishedAt: new Date() },
      }),
    );

    await this.prisma.$transaction(writes);

    return {
      status: 'ok',
      runId,
      ...counts,
      unchanged,
      skipped: { ...skipped, deleted },
    };
  }
}

export function changedFields(
  current: Sermon,
  row: SermonRow,
): Prisma.SermonUpdateInput | null {
  const data: Prisma.SermonUpdateInput = {};
  if (current.rawTitle !== row.rawTitle) data.rawTitle = row.rawTitle;
  if (current.title !== row.title) data.title = row.title;
  // Staff edits win (block 5.3): a field set in the admin panel is never overwritten.
  if (current.preacherSource !== 'ADMIN' && current.preacher !== row.preacher) {
    data.preacher = row.preacher;
  }
  if (current.seriesSource !== 'ADMIN') {
    if (current.series !== row.series) data.series = row.series;
    if (current.part !== row.part) data.part = row.part;
  }
  if (current.durationSec !== row.durationSec) {
    data.durationSec = row.durationSec;
  }
  if (current.publishedAt.getTime() !== row.publishedAt.getTime()) {
    data.publishedAt = row.publishedAt;
  }
  if (current.embeddable !== row.embeddable) data.embeddable = row.embeddable;
  if (current.topicSource !== 'ADMIN' && current.topic !== row.topic) {
    data.topic = row.topic;
  }
  if (current.removedAt) data.removedAt = null;
  return Object.keys(data).length > 0 ? data : null;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
