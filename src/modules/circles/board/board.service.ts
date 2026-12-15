import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_TIMEZONE,
  type LocalDate,
  addDays,
  localDateFromDb,
  localDateToDb,
  localToday,
  normalizeTimeZone,
} from '../../../common/utils/dates';
import { CircleRole, Prisma, Track } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { BOARD_CLOCK, type BoardClock } from './board.clock';
import {
  DEFAULT_BOARD_TRACK,
  circleStreak,
  doneForCircle,
  isCounted,
  memberDetail,
  streakHistoryStart,
  todayTrackLabels,
} from './counting-rules';

/** How long a board is kept in Redis. */
export const BOARD_CACHE_TTL_SECONDS = 60;
/** Redis key of a circle's board (under the app's `lamba:` prefix). */
export const boardCacheKey = (circleId: string) => `board:${circleId}`;

/** One current member on a board. Internal: the circle response shows only part of it. */
export type BoardMember = {
  userId: string;
  name: string;
  role: CircleRole;
  /** A doer: on the count and in the streak */
  counted: boolean;
  timeZone: string;
  /** Their today, in their own time zone */
  today: LocalDate;
  /** They did the circle's track today (their own `DayTrack`) */
  done: boolean;
  /** Someone stood in the gap for them today in this circle */
  covered: boolean;
  /** `done || covered`: what the app's `Member.doneToday` shows */
  doneToday: boolean;
  /** Who covered them today (display name), when covered */
  coveredBy: string | null;
  /** The same two facts for their yesterday (4.7: who missed yesterday) */
  doneYesterday: boolean;
  coveredYesterday: boolean;
  /** Minutes of their finished prayer sessions today */
  prayedMinutes: number;
  /** The app's `Member.detail` */
  detail: string;
  /** The app's `PartnerInfo.todayTracks` for this member */
  todayTracks: string[];
};

/** A circle's board, as computed (and cached) for everyone in it. */
export type Board = {
  circleId: string;
  /** The track the challenge counts */
  track: Track;
  challengeId: string | null;
  /** The challenge's first day, or null with no challenge */
  startedOn: LocalDate | null;
  /** The shared circle streak (counting-rules.ts `circleStreak`) */
  streak: number;
  /** Counted (doer) members */
  countedCount: number;
  /** Counted members done or covered today */
  doneCount: number;
  /** Current members, oldest first */
  members: BoardMember[];
};

/** What the caller already knows about a circle, to tell whether a cached board still fits. */
export type BoardExpectation = {
  id: string;
  challengeId: string | null;
  startedOn: LocalDate | null;
  members: readonly { userId: string; role: CircleRole }[];
};

/** One row of the board query: a current member of one of the circles asked for. */
type BoardRow = {
  circleId: string;
  challengeId: string | null;
  challengeStartOn: Date | null;
  track: Track | null;
  userId: string;
  role: CircleRole;
  joinedAt: Date;
  name: string;
  timezone: string | null;
  /** `YYYY-MM-DD` days the circle's track was done (since the streak's history start) */
  trackDates: string[] | null;
  /** `YYYY-MM-DD:TRACK`, every track done in the recent window */
  recentTracks: string[] | null;
  /** `YYYY-MM-DD:minutes`, finished prayer per day in the recent window */
  recentMinutes: string[] | null;
  /** Gap covers for this member in this circle since the history start */
  covers: { date: string; by: string }[] | null;
};

/**
 * Circle boards (block 4.6, backend.md §8 "Boards"): for each member, done today on the
 * challenge's track, on their own local day; covered when someone stood in the gap; the
 * shared circle streak. See counting-rules.ts for the rules.
 *
 * **One query** reads every member of every circle asked for (`computeBoards`): members,
 * their names and time zones, their days on the track, their recent ticks and prayer
 * minutes, and the gap covers, with `LATERAL` subqueries.
 *
 * **Cache:** a board is kept in Redis for 60 s (`board:{circleId}`) and deleted when a
 * member's `DayTrack` changes (`userChanged`, called after a sync push commits) or a gap
 * cover changes (`circleChanged`, for 4.7). A cached board is also thrown away when it no
 * longer fits: a member's day has turned, or the members, their roles or the challenge
 * differ from the circle row being shown. Redis down: computed without the cache.
 */
@Injectable()
export class BoardService {
  private readonly logger = new Logger('Boards');

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Inject(BOARD_CLOCK) private readonly clock: BoardClock,
  ) {}

  /**
   * Boards for circle responses (`GET /circles`, `GET /circles/:id`), from the cache when
   * a cached board still fits `circles`; the rest computed in one query and cached.
   */
  async boardsFor(
    circles: readonly BoardExpectation[],
  ): Promise<Map<string, Board>> {
    const now = this.clock();
    const boards = new Map<string, Board>();
    if (!circles.length) return boards;

    const cached = await this.readCache(circles.map((c) => c.id));
    for (const circle of circles) {
      const board = cached.get(circle.id);
      if (board && fits(board, circle, now)) boards.set(circle.id, board);
    }

    const missing = circles.map((c) => c.id).filter((id) => !boards.has(id));
    if (missing.length) {
      const fresh = await this.computeBoards(missing, now);
      for (const [id, board] of fresh) boards.set(id, board);
      await this.writeCache([...fresh.values()]);
    }
    return boards;
  }

  /**
   * Fresh boards, never from the cache: for actions and jobs that must be exact (4.7 stand
   * in the gap, 4.9 the evening job). One query for all the circles. A circle that is
   * deleted, or has nobody in it, is left out.
   */
  async computeBoards(
    circleIds: readonly string[],
    now: Date = this.clock(),
  ): Promise<Map<string, Board>> {
    const boards = new Map<string, Board>();
    if (!circleIds.length) return boards;

    // Any time zone's today is within a day of UTC's.
    const utcToday = localToday('UTC', now);
    const windowStart = addDays(utcToday, -2); // yesterday, in the zones furthest behind
    const windowEnd = addDays(utcToday, 1);
    const historyStart = streakHistoryStart(utcToday);

    const rows = await this.prisma.$queryRaw<BoardRow[]>`
      SELECT
        m."circleId",
        c."challengeId",
        CASE WHEN c."challengeId" IS NULL THEN NULL
          ELSE COALESCE(c."challengeStartOn", c."createdAt"::date) END AS "challengeStartOn",
        ch.track,
        m."userId",
        m.role,
        m."joinedAt",
        u.name,
        u.timezone,
        dt.dates AS "trackDates",
        rt.items AS "recentTracks",
        ps.items AS "recentMinutes",
        gc.items AS covers
      FROM "CircleMember" m
      JOIN "Circle" c ON c.id = m."circleId"
      JOIN "User" u ON u.id = m."userId"
      LEFT JOIN "Challenge" ch ON ch.id = c."challengeId"
      LEFT JOIN LATERAL (
        SELECT array_agg(to_char(d."localDate", 'YYYY-MM-DD')) AS dates
        FROM "DayTrack" d
        WHERE d."userId" = m."userId"
          AND d.track = COALESCE(ch.track, ${DEFAULT_BOARD_TRACK}::"Track")
          AND d."localDate" >= GREATEST(
            CASE WHEN c."challengeId" IS NULL THEN ${localDateToDb(windowStart)}::date
              ELSE COALESCE(c."challengeStartOn", c."createdAt"::date) END,
            ${localDateToDb(historyStart)}::date
          )
          AND d."localDate" <= ${localDateToDb(windowEnd)}::date
      ) dt ON true
      LEFT JOIN LATERAL (
        SELECT array_agg(to_char(d."localDate", 'YYYY-MM-DD') || ':' || d.track::text) AS items
        FROM "DayTrack" d
        WHERE d."userId" = m."userId"
          AND d."localDate" BETWEEN ${localDateToDb(windowStart)}::date AND ${localDateToDb(windowEnd)}::date
      ) rt ON true
      LEFT JOIN LATERAL (
        SELECT array_agg(to_char(s."localDate", 'YYYY-MM-DD') || ':' || s.total) AS items
        FROM (
          SELECT p."localDate", SUM(p.minutes) AS total
          FROM "PrayerSession" p
          WHERE p."userId" = m."userId"
            AND p."finishedAt" IS NOT NULL
            AND p."localDate" BETWEEN ${localDateToDb(windowStart)}::date AND ${localDateToDb(windowEnd)}::date
          GROUP BY p."localDate"
        ) s
      ) ps ON true
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object(
          'date', to_char(g."forLocalDate", 'YYYY-MM-DD'),
          'by', b.name
        )) AS items
        FROM "GapCover" g
        JOIN "User" b ON b.id = g."byUserId"
        WHERE g."circleId" = m."circleId"
          AND g."forUserId" = m."userId"
          AND g."forLocalDate" >= ${localDateToDb(historyStart)}::date
          AND g."forLocalDate" <= ${localDateToDb(windowEnd)}::date
      ) gc ON true
      WHERE m."circleId" IN (${Prisma.join([...circleIds])})
        AND m."leftAt" IS NULL
        AND c."deletedAt" IS NULL
      ORDER BY m."circleId", m."joinedAt", m.id
    `;

    const byCircle = new Map<string, BoardRow[]>();
    for (const row of rows) {
      const list = byCircle.get(row.circleId) ?? [];
      list.push(row);
      byCircle.set(row.circleId, list);
    }
    for (const [circleId, members] of byCircle) {
      boards.set(circleId, buildBoard(circleId, members, now));
    }
    return boards;
  }

  /** One fresh board (see `computeBoards`), or null for a deleted or empty circle. */
  async computeBoard(
    circleId: string,
    now: Date = this.clock(),
  ): Promise<Board | null> {
    return (await this.computeBoards([circleId], now)).get(circleId) ?? null;
  }

  /**
   * A member's `DayTrack` (or prayer minutes) changed: drop the boards of every circle they
   * are in. One lookup of their circle ids, then one `DEL`. Called after the sync push
   * commits. Never throws: a failure only leaves a board up to 60 s old.
   */
  async userChanged(userId: string): Promise<void> {
    try {
      const rows = await this.prisma.circleMember.findMany({
        where: { userId, leftAt: null },
        select: { circleId: true },
      });
      await this.circlesChanged(rows.map((r) => r.circleId));
    } catch (err) {
      this.logger.warn(
        `Could not clear the boards of a user: ${(err as Error).message}`,
      );
    }
  }

  /** A gap cover in this circle was made or removed (4.7 calls this after its commit). */
  async circleChanged(circleId: string): Promise<void> {
    await this.circlesChanged([circleId]);
  }

  /** Drops these circles' cached boards. Never throws. */
  async circlesChanged(circleIds: readonly string[]): Promise<void> {
    if (!circleIds.length) return;
    try {
      await this.redis.client.del(...circleIds.map(boardCacheKey));
    } catch (err) {
      this.logger.warn(
        `Could not clear cached boards: ${(err as Error).message}`,
      );
    }
  }

  /** Counted members not done or covered today (4.9: "who isn't done"). */
  static notDoneToday(board: Board): BoardMember[] {
    return board.members.filter((m) => m.counted && !m.doneToday);
  }

  /** Counted members neither done nor covered on their yesterday (4.7: "who missed yesterday"). */
  static missedYesterday(board: Board): BoardMember[] {
    return board.members.filter(
      (m) => m.counted && !doneForCircle(m.doneYesterday, m.coveredYesterday),
    );
  }

  private async readCache(
    circleIds: readonly string[],
  ): Promise<Map<string, Board>> {
    const boards = new Map<string, Board>();
    try {
      const values = await this.redis.client.mget(
        ...circleIds.map(boardCacheKey),
      );
      values.forEach((value, i) => {
        if (value) boards.set(circleIds[i], JSON.parse(value) as Board);
      });
    } catch (err) {
      this.logger.warn(`Board cache unavailable: ${(err as Error).message}`);
    }
    return boards;
  }

  private async writeCache(boards: readonly Board[]): Promise<void> {
    if (!boards.length) return;
    try {
      const multi = this.redis.client.multi();
      for (const board of boards) {
        multi.set(
          boardCacheKey(board.circleId),
          JSON.stringify(board),
          'EX',
          BOARD_CACHE_TTL_SECONDS,
        );
      }
      await multi.exec();
    } catch (err) {
      this.logger.warn(`Could not cache boards: ${(err as Error).message}`);
    }
  }
}

/**
 * A cached board still describes the circle: same challenge and start, the same members
 * with the same roles, and every member still on the same day.
 */
function fits(board: Board, circle: BoardExpectation, now: Date): boolean {
  if (
    board.challengeId !== circle.challengeId ||
    board.startedOn !== circle.startedOn ||
    board.members.length !== circle.members.length
  ) {
    return false;
  }
  const roles = new Map(board.members.map((m) => [m.userId, m.role]));
  return (
    circle.members.every((m) => roles.get(m.userId) === m.role) &&
    board.members.every((m) => localToday(m.timeZone, now) === m.today)
  );
}

/** Splits `"2026-12-15:rest"` items into a map of day → rests. */
function byDay(items: readonly string[] | null): Map<LocalDate, string[]> {
  const map = new Map<LocalDate, string[]>();
  for (const item of items ?? []) {
    const day = item.slice(0, 10);
    const list = map.get(day) ?? [];
    list.push(item.slice(11));
    map.set(day, list);
  }
  return map;
}

function buildBoard(circleId: string, rows: BoardRow[], now: Date): Board {
  const first = rows[0];
  const track = first.track ?? DEFAULT_BOARD_TRACK;
  const startedOn = first.challengeStartOn
    ? localDateFromDb(first.challengeStartOn)
    : null;

  const streakMembers: Parameters<typeof circleStreak>[0][number][] = [];
  const members = rows.map((row): BoardMember => {
    const timeZone = normalizeTimeZone(row.timezone) ?? DEFAULT_TIMEZONE;
    const today = localToday(timeZone, now);
    const yesterday = addDays(today, -1);

    const done = new Set(row.trackDates ?? []);
    const covers = row.covers ?? [];
    const covered = new Set(covers.map((c) => c.date));
    const coverToday = covers.find((c) => c.date === today);
    const minutesByDay = byDay(row.recentMinutes);
    const prayedMinutes = Number(minutesByDay.get(today)?.[0] ?? 0);
    const tracksToday = new Set(
      (byDay(row.recentTracks).get(today) ?? []) as Track[],
    );

    const counted = isCounted(row.role);
    const doneToday = done.has(today);
    const coveredToday = covered.has(today);
    if (counted) {
      streakMembers.push({
        today,
        joinedOn: localToday(timeZone, row.joinedAt),
        done,
        covered,
      });
    }
    return {
      userId: row.userId,
      name: row.name,
      role: row.role,
      counted,
      timeZone,
      today,
      done: doneToday,
      covered: coveredToday,
      doneToday: doneForCircle(doneToday, coveredToday),
      coveredBy: coverToday?.by ?? null,
      doneYesterday: done.has(yesterday),
      coveredYesterday: covered.has(yesterday),
      prayedMinutes,
      detail: memberDetail({
        role: row.role,
        track,
        done: doneToday,
        covered: coveredToday,
        coveredBy: coverToday?.by ?? null,
        prayedMinutes,
      }),
      todayTracks: todayTrackLabels(tracksToday, prayedMinutes),
    };
  });

  const counted = members.filter((m) => m.counted);
  return {
    circleId,
    track,
    challengeId: first.challengeId,
    startedOn,
    streak: circleStreak(streakMembers, startedOn),
    countedCount: counted.length,
    doneCount: counted.filter((m) => m.doneToday).length,
    members,
  };
}
