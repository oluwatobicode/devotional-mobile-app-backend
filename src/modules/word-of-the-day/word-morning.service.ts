import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  addDays,
  DEFAULT_TIMEZONE,
  localDateToDb,
  localToday,
  normalizeTimeZone,
} from '../../common/utils/dates';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { verseRefName } from '../sync/verse-refs';
import { NotificationsService } from '../notifications/notifications.service';
import {
  inLocalHourOrSkipped,
  localTimeToUtc,
  zonesDueAtHour,
} from './morning-time';
import {
  type LibraryVerse,
  type SavedWord,
  WORD_CLOCK,
  type WordClock,
  WordOfTheDayService,
} from './word-of-the-day.service';

// words are computed in the 02:00 hour of the user's own zone (03:00 when dst skips it)
export const WORD_LOCAL_HOUR = 2;
// users read per page
export const WORD_PAGE_SIZE = 200;
// users computed at once within a page
export const WORD_CONCURRENCY = 4;
// the morning push goes at 07:00 local for everyone (the app's own reminder is 06:00)
export const WORD_PUSH_HOUR = 7;
// no morning push once it is this late locally (a very late retry)
export const WORD_PUSH_LATEST_HOUR = 12;
// users with no device and no tick for this long get theirs on request only
export const WORD_ACTIVE_DAYS = 30;

export interface WordMorningResult {
  // stored time zones in the 02:00 hour
  zones: number;
  // users read in those zones
  users: number;
  // words saved or already there
  words: number;
  // true when no verse is approved: nothing computed
  noVerses: boolean;
  pushQueued: number;
  // already queued for that day (a retry or overlapping run)
  pushAlready: number;
  // reminders off or no device
  pushOff: number;
  // past WORD_PUSH_LATEST_HOUR locally
  pushLate: number;
  // users deleted during the run: skipped, not a failure
  gone: number;
  // users whose word or push failed (the job fails and BullMQ retries)
  failed: number;
}

interface Candidate {
  id: string;
  timezone: string;
  canPush: boolean;
}

// hourly: word for users at local 02:00, morning push queued once per day
@Injectable()
export class WordMorningService {
  private readonly logger = new Logger('WordOfTheDay');
  // users per page; tests lower it to cover paging
  pageSize = WORD_PAGE_SIZE;

  constructor(
    private readonly prisma: PrismaService,
    private readonly words: WordOfTheDayService,
    private readonly notifications: NotificationsService,
    @Inject(WORD_CLOCK) private readonly clock: WordClock,
  ) {}

  async run(now: Date = this.clock()): Promise<WordMorningResult> {
    const result: WordMorningResult = {
      zones: 0,
      users: 0,
      words: 0,
      noVerses: false,
      pushQueued: 0,
      pushAlready: 0,
      pushOff: 0,
      pushLate: 0,
      gone: 0,
      failed: 0,
    };
    const zones = zonesDueAtHour(await this.zonesInUse(), now, WORD_LOCAL_HOUR);
    result.zones = zones.length;
    const failures: Error[] = [];

    if (zones.length) {
      const verses = await this.words.approvedVerses();
      if (!verses.length) {
        result.noVerses = true;
        this.logger.warn(
          'Word of the day: no approved verses, nothing to pick',
        );
        return result;
      }
      let after: string | null = null;
      for (;;) {
        const page = await this.candidates(zones, after, now);
        if (!page.length) break;
        after = page[page.length - 1].id;
        result.users += page.length;
        for (let i = 0; i < page.length; i += WORD_CONCURRENCY) {
          await Promise.all(
            page.slice(i, i + WORD_CONCURRENCY).map(async (user) => {
              try {
                await this.forUser(user, now, verses, result);
              } catch (err) {
                // deleted mid-run: their rows' foreign keys fail; nothing to do
                if (await this.isGone(user.id)) {
                  result.gone++;
                  return;
                }
                result.failed++;
                failures.push(
                  err instanceof Error ? err : new Error(String(err)),
                );
                this.logger.error(
                  `Word of the day failed for a user: ${(err as Error).message}`,
                );
              }
            }),
          );
        }
        if (page.length < this.pageSize) break;
      }
    }

    this.logger.log(
      `Word of the day: ${result.zones} zones, ${result.users} users, ${result.words} words, ` +
        `${result.pushQueued} pushes queued, ${result.pushAlready} already queued, ` +
        `${result.pushOff} off or no device, ${result.pushLate} too late, ${result.gone} deleted, ${result.failed} failed`,
    );
    if (failures.length) throw failures[0];
    return result;
  }

  private async forUser(
    user: Candidate,
    now: Date,
    verses: readonly LibraryVerse[],
    result: WordMorningResult,
  ): Promise<void> {
    const zone = normalizeTimeZone(user.timezone) ?? DEFAULT_TIMEZONE;
    // the sql matched the stored zone; the normalised one has the last word
    if (!inLocalHourOrSkipped(zone, now, WORD_LOCAL_HOUR)) return;
    const today = localToday(zone, now);
    const word = await this.words.ensure(user.id, today, {
      today,
      now,
      verses,
    });
    if (!word) return;
    result.words++;
    if (!user.canPush) {
      result.pushOff++;
      return;
    }
    if (word.pushQueuedAt) {
      result.pushAlready++;
      return;
    }
    if (now >= localTimeToUtc(today, WORD_PUSH_LATEST_HOUR, zone)) {
      result.pushLate++;
      return;
    }
    const at = localTimeToUtc(today, WORD_PUSH_HOUR, zone);
    const queued = await this.queuePush(word, now, at > now ? at : now);
    if (queued === 'queued') result.pushQueued++;
    else if (queued === 'gone') result.gone++;
    else result.pushAlready++;
  }

  // lock order: user row (key share), word row, notify's sync lock (backend.md §12)
  private queuePush(
    word: SavedWord,
    now: Date,
    sendAfter: Date,
  ): Promise<'queued' | 'already' | 'gone'> {
    return this.prisma.$transaction(async (tx) => {
      // first, as account deletion locks the user row before its cascade
      const user = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "User" WHERE id = ${word.userId} FOR KEY SHARE`;
      if (!user.length) return 'gone';
      const claimed = await tx.$executeRaw`
        UPDATE "WordOfTheDay" SET "pushQueuedAt" = ${now}
        WHERE "userId" = ${word.userId} AND "localDate" = ${localDateToDb(word.date)}
          AND "pushQueuedAt" IS NULL`;
      if (!claimed) return 'already';
      await this.notifications.notify(tx, {
        kind: 'wordOfTheDay',
        to: word.userId,
        params: {
          day: word.date,
          ref: verseRefName(word.verse),
          text: word.verse.text,
        },
        now,
        sendAfter,
      });
      return 'queued';
    });
  }

  private async isGone(userId: string): Promise<boolean> {
    try {
      const n = await this.prisma.user.count({ where: { id: userId } });
      return n === 0;
    } catch {
      return false;
    }
  }

  // distinct stored zones of users who aren't suspended
  private async zonesInUse(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ timezone: string }[]>`
      SELECT DISTINCT timezone FROM "User" WHERE "suspendedAt" IS NULL`;
    return rows.map((r) => r.timezone);
  }

  // one page of users in `zones` with a device or a tick in the last 30 days
  private candidates(
    zones: readonly string[],
    after: string | null,
    now: Date,
  ): Promise<Candidate[]> {
    const recent = localDateToDb(
      addDays(now.toISOString().slice(0, 10), -WORD_ACTIVE_DAYS - 1),
    );
    const from = after ? Prisma.sql`AND u.id > ${after}` : Prisma.empty;
    return this.prisma.$queryRaw<Candidate[]>`
      SELECT u.id, u.timezone,
        (p."notifyDailyReminder" IS NOT FALSE
          AND EXISTS (SELECT 1 FROM "PushToken" t WHERE t."userId" = u.id)) AS "canPush"
      FROM "User" u
      LEFT JOIN "Preferences" p ON p."userId" = u.id
      WHERE u.timezone IN (${Prisma.join([...zones])})
        AND u."suspendedAt" IS NULL
        AND (EXISTS (SELECT 1 FROM "PushToken" t WHERE t."userId" = u.id)
          OR EXISTS (SELECT 1 FROM "DayTrack" d WHERE d."userId" = u.id AND d."localDate" >= ${recent}))
        ${from}
      ORDER BY u.id
      LIMIT ${this.pageSize}`;
  }
}
