import { Inject, Injectable, Logger } from '@nestjs/common';
import { type LocalDate, addDays, localToday } from '../../common/utils/dates';
import {
  EngagementSegment,
  Prisma,
  Track,
} from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DEFAULT_PLAN } from '../sync/sync.service';
import {
  type ActiveDay,
  type EngagementValues,
  computeEngagement,
  engagementZone,
} from './engagement-rules';

/** The job's "now". A provider so tests can pin it; everywhere else the real clock. */
export const ENGAGEMENT_CLOCK = Symbol('ENGAGEMENT_CLOCK');
export type EngagementClock = () => Date;
export const systemEngagementClock: EngagementClock = () => new Date();

/** Users read, computed and written per batch. */
export const ENGAGEMENT_PAGE_SIZE = 1000;

/**
 * Days of history loaded per batch, before the earliest local today in it. Covers the 30-day
 * window and almost every streak; a user whose streak reaches further back gets their whole
 * history loaded on its own (`fullHistory` in the result).
 */
export const ENGAGEMENT_HISTORY_DAYS = 62;

export type SegmentCounts = Record<EngagementSegment, number>;

export interface EngagementResult {
  /** Users computed and written. */
  users: number;
  /** Batches. */
  batches: number;
  /** Users whose streak went past the loaded window, so their whole history was read. */
  fullHistory: number;
  /** Users skipped because they were deleted while the batch ran. */
  skipped: number;
  /** Users per segment after this run. */
  segments: SegmentCounts;
}

export interface SegmentOverview {
  /** Users per segment. Users with no row yet (they signed up after the last run) count as NEW. */
  counts: SegmentCounts;
  /** All users (the sum of `counts`). */
  total: number;
  /** When the newest row was computed; null before the first run. */
  computedAt: Date | null;
}

interface UserRow {
  id: string;
  timezone: string | null;
  createdAt: Date;
  tracks: Track[] | null;
}

const emptyCounts = (): SegmentCounts => ({
  NEW: 0,
  ACTIVE: 0,
  SLIPPING: 0,
  INACTIVE: 0,
  LAPSED: 0,
});

/**
 * The daily `engagement` job's work (block 5.1, backend.md §19 "Engagement", §14): fills
 * `UserEngagement` for every user: last active day, segment, streak, active days in the last 30
 * and tracks used. The rules are in `engagement-rules.ts`.
 *
 * **Scale.** Users are read in batches of 1,000 (keyset on id), never all at once. Per batch:
 * one user query (with their plan), one query for the latest active day per user (an index seek
 * each), one for the active days of the last ~2 months grouped per day, one for grace days in the
 * same window; then one upsert for the whole batch. Users whose streak reaches the window's start
 * get their whole history read in one more query for just them.
 *
 * **Idempotent.** Each row is a function of the user's rows and `now`, written with an upsert:
 * running twice (a retry, a run started by hand) gives the same rows. Every run rewrites every
 * row, so `updatedAt` is when it was last computed.
 *
 * **Deleted users.** Rows cascade with the user. The upsert joins `User` with `FOR KEY SHARE`,
 * so a user deleted while their batch runs is skipped instead of failing the batch.
 *
 * Logs counts only, never ids or emails.
 */
@Injectable()
export class EngagementService {
  private readonly logger = new Logger('Engagement');
  /** Users per batch; tests lower it to cover paging. */
  pageSize = ENGAGEMENT_PAGE_SIZE;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENGAGEMENT_CLOCK) private readonly clock: EngagementClock,
  ) {}

  /** Recomputes every user's row. Safe to run twice; a run started by hand does the same. */
  async run(now: Date = this.clock()): Promise<EngagementResult> {
    const started = Date.now();
    const result: EngagementResult = {
      users: 0,
      batches: 0,
      fullHistory: 0,
      skipped: 0,
      segments: emptyCounts(),
    };

    let after = '';
    for (;;) {
      const users = await this.prisma.$queryRaw<UserRow[]>`
        SELECT u.id, u.timezone, u."createdAt", p.tracks::text[] AS tracks
        FROM "User" u
        LEFT JOIN "Preferences" p ON p."userId" = u.id
        WHERE u.id > ${after}
        ORDER BY u.id
        LIMIT ${this.pageSize}`;
      if (!users.length) break;
      after = users[users.length - 1].id;
      result.batches++;

      const rows = await this.computeBatch(users, now, result);
      const written = await this.write(rows, now);
      result.users += written.length;
      result.skipped += rows.length - written.length;
      for (const segment of written) result.segments[segment]++;
      if (users.length < this.pageSize) break;
    }

    this.logger.log(
      `Engagement computed: ${result.users} users in ${result.batches} batches ` +
        `(${result.fullHistory} full histories, ${result.skipped} skipped) in ${Date.now() - started} ms; ` +
        Object.entries(result.segments)
          .map(([s, n]) => `${s} ${n}`)
          .join(', '),
    );
    return result;
  }

  /** Users per segment, for the admin overview (5.6) and campaigns to a segment. */
  async segmentCounts(
    options: { excludeStaff?: boolean } = {},
  ): Promise<SegmentOverview> {
    const staff = options.excludeStaff
      ? Prisma.sql`WHERE u."staffRole" IS NULL`
      : Prisma.empty;
    const rows = await this.prisma.$queryRaw<
      { segment: EngagementSegment; n: bigint; computedAt: Date | null }[]
    >`
      SELECT COALESCE(e.segment::text, 'NEW') AS segment, count(*) AS n,
             max(e."updatedAt") AS "computedAt"
      FROM "User" u
      LEFT JOIN "UserEngagement" e ON e."userId" = u.id
      ${staff}
      GROUP BY 1`;
    const counts = emptyCounts();
    let total = 0;
    let computedAt: Date | null = null;
    for (const r of rows) {
      counts[r.segment] = Number(r.n);
      total += Number(r.n);
      if (r.computedAt && (!computedAt || r.computedAt > computedAt)) {
        computedAt = r.computedAt;
      }
    }
    return { counts, total, computedAt };
  }

  /** Computes one batch's rows (no writes). */
  private async computeBatch(
    users: UserRow[],
    now: Date,
    result: EngagementResult,
  ): Promise<(EngagementValues & { userId: string })[]> {
    const ids = users.map((u) => u.id);
    const earliestToday = users
      .map((u) => localToday(engagementZone(u.timezone), now))
      .reduce((a, b) => (a < b ? a : b));
    const historyFrom = addDays(earliestToday, -ENGAGEMENT_HISTORY_DAYS);

    const [last, days, graces] = await Promise.all([
      this.lastActive(ids),
      this.activeDays(ids, historyFrom),
      this.graceDays(ids, historyFrom),
    ]);

    const rows: (EngagementValues & { userId: string })[] = [];
    const longStreaks: UserRow[] = [];
    for (const user of users) {
      const values = computeEngagement(
        {
          timezone: user.timezone,
          createdAt: user.createdAt,
          plan: user.tracks ?? DEFAULT_PLAN,
          days: days.get(user.id) ?? [],
          graceUsed: graces.get(user.id) ?? [],
          lastActiveOn: last.get(user.id) ?? null,
          historyFrom,
        },
        now,
      );
      if (values.needsFullHistory) {
        longStreaks.push(user);
        continue;
      }
      rows.push({ userId: user.id, ...pick(values) });
    }

    if (longStreaks.length) {
      result.fullHistory += longStreaks.length;
      const longIds = longStreaks.map((u) => u.id);
      const [allDays, allGraces] = await Promise.all([
        this.activeDays(longIds, null),
        this.graceDays(longIds, null),
      ]);
      for (const user of longStreaks) {
        const values = computeEngagement(
          {
            timezone: user.timezone,
            createdAt: user.createdAt,
            plan: user.tracks ?? DEFAULT_PLAN,
            days: allDays.get(user.id) ?? [],
            graceUsed: allGraces.get(user.id) ?? [],
            lastActiveOn: last.get(user.id) ?? null,
            historyFrom: null,
          },
          now,
        );
        rows.push({ userId: user.id, ...pick(values) });
      }
    }
    return rows;
  }

  /** The latest day with any `DayTrack`, per user (one index seek each). */
  private async lastActive(ids: string[]): Promise<Map<string, LocalDate>> {
    const rows = await this.prisma.$queryRaw<{ id: string; day: string }[]>`
      SELECT u.id, d."localDate"::text AS day
      FROM unnest(${ids}::text[]) AS u(id)
      CROSS JOIN LATERAL (
        SELECT "localDate" FROM "DayTrack"
        WHERE "userId" = u.id
        ORDER BY "localDate" DESC
        LIMIT 1
      ) d`;
    return new Map(rows.map((r) => [r.id, r.day]));
  }

  /** Days with ticks on or after `from` (all of them when null), with that day's tracks. */
  private async activeDays(
    ids: string[],
    from: LocalDate | null,
  ): Promise<Map<string, ActiveDay[]>> {
    const rows = await this.prisma.$queryRaw<
      { userId: string; day: string; tracks: Track[] }[]
    >`
      SELECT "userId", "localDate"::text AS day, array_agg(track::text) AS tracks
      FROM "DayTrack"
      WHERE "userId" = ANY(${ids}::text[])
        ${since(from)}
      GROUP BY "userId", "localDate"`;
    const byUser = new Map<string, ActiveDay[]>();
    for (const r of rows) {
      const list = byUser.get(r.userId) ?? [];
      list.push({ localDate: r.day, tracks: r.tracks });
      byUser.set(r.userId, list);
    }
    return byUser;
  }

  /** Grace days on or after `from` (all of them when null). */
  private async graceDays(
    ids: string[],
    from: LocalDate | null,
  ): Promise<Map<string, LocalDate[]>> {
    const rows = await this.prisma.$queryRaw<{ userId: string; day: string }[]>`
      SELECT "userId", "localDate"::text AS day
      FROM "GraceDay"
      WHERE "userId" = ANY(${ids}::text[])
        ${since(from)}`;
    const byUser = new Map<string, LocalDate[]>();
    for (const r of rows) {
      const list = byUser.get(r.userId) ?? [];
      list.push(r.day);
      byUser.set(r.userId, list);
    }
    return byUser;
  }

  /**
   * One upsert for the batch. Users deleted since they were read are skipped (the join with
   * `User` takes `FOR KEY SHARE`, so a delete in progress is waited for and then the row is
   * left out, rather than failing the batch on the foreign key). Returns the written rows' segments.
   */
  private async write(
    rows: (EngagementValues & { userId: string })[],
    now: Date,
  ): Promise<EngagementSegment[]> {
    if (!rows.length) return [];
    const payload = JSON.stringify(rows);
    const written = await this.prisma.$queryRaw<
      { segment: EngagementSegment }[]
    >`
      INSERT INTO "UserEngagement"
        ("userId", "lastActiveOn", segment, streak, "activeDays30", "tracksUsed", "updatedAt")
      SELECT r."userId", r."lastActiveOn", r.segment::"EngagementSegment", r.streak,
             r."activeDays30", r."tracksUsed"::"Track"[], ${now}
      FROM jsonb_to_recordset(${payload}::jsonb) AS r(
        "userId" text, "lastActiveOn" date, segment text, streak int,
        "activeDays30" int, "tracksUsed" text[])
      JOIN "User" u ON u.id = r."userId"
      ORDER BY r."userId"
      FOR KEY SHARE OF u
      ON CONFLICT ("userId") DO UPDATE SET
        "lastActiveOn" = EXCLUDED."lastActiveOn",
        segment = EXCLUDED.segment,
        streak = EXCLUDED.streak,
        "activeDays30" = EXCLUDED."activeDays30",
        "tracksUsed" = EXCLUDED."tracksUsed",
        "updatedAt" = EXCLUDED."updatedAt"
      RETURNING segment::text AS segment`;
    return written.map((r) => r.segment);
  }
}

/** `AND "localDate" >= from`, or nothing when the whole history is wanted. */
function since(from: LocalDate | null): Prisma.Sql {
  return from === null
    ? Prisma.empty
    : Prisma.sql`AND "localDate" >= ${from}::date`;
}

/** The stored fields only. */
function pick(v: EngagementValues): EngagementValues {
  return {
    lastActiveOn: v.lastActiveOn,
    segment: v.segment,
    streak: v.streak,
    activeDays30: v.activeDays30,
    tracksUsed: v.tracksUsed,
  };
}
