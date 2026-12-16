import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  addDays,
  DEFAULT_TIMEZONE,
  localDateFromDb,
  localToday,
} from '../../../common/utils/dates';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import type { AdminOverview } from '../../../types/admin-campaigns.types';
import { EngagementService } from '../../engagement/engagement.service';
import { ADMIN_CLOCK, type AdminClock } from '../admin.clock';

/** Redis key of the cached overview (under the app's `lamba:` prefix). */
export const OVERVIEW_CACHE_KEY = 'admin-overview:v1';
/** How long one computation is served (docs/backend.md §19: 10 minutes). */
export const OVERVIEW_CACHE_MS = 10 * 60_000;
/** Days in the daily series. */
export const OVERVIEW_SERIES_DAYS = 30;

const n = (v: bigint | number | null | undefined) => Number(v ?? 0);

/**
 * The staff overview (block 5.6). A handful of aggregate queries, never a list of users;
 * **staff accounts are never counted** (`staffRole` set), so the team's own test accounts
 * don't inflate the numbers. Days are Lagos days (WAT): sign-ups by the Lagos day of
 * `createdAt`; activity by the `DayTrack` local day (each person's own calendar, so "today"
 * includes people a few hours ahead whose day already turned, as in 5.1).
 *
 * Cached in Redis for 10 minutes. The cached copy carries its `computedAt` and is only used
 * while `now - computedAt < 10 min` on the admin clock (the Redis TTL is the same, as a
 * backstop), so tests can pin the clock. Redis down: computed fresh every time.
 */
@Injectable()
export class AdminOverviewService {
  private readonly logger = new Logger(AdminOverviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly engagement: EngagementService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async get(): Promise<AdminOverview> {
    const now = this.clock();
    const cached = await this.readCache(now);
    if (cached) return { ...cached, cached: true };

    const fresh = await this.compute(now);
    try {
      await this.redis.client.set(
        OVERVIEW_CACHE_KEY,
        JSON.stringify(fresh),
        'PX',
        OVERVIEW_CACHE_MS,
      );
    } catch (err) {
      this.logger.warn(
        `Could not cache the overview: ${(err as Error).message}`,
      );
    }
    return fresh;
  }

  private async readCache(now: Date): Promise<AdminOverview | null> {
    try {
      const raw = await this.redis.client.get(OVERVIEW_CACHE_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw) as AdminOverview;
      const age = now.getTime() - Date.parse(value.computedAt);
      return age >= 0 && age < OVERVIEW_CACHE_MS ? value : null;
    } catch {
      return null;
    }
  }

  private async compute(now: Date): Promise<AdminOverview> {
    const zone = DEFAULT_TIMEZONE;
    const today = localToday(zone, now);
    const from7 = addDays(today, -6);
    const from30 = addDays(today, -(OVERVIEW_SERIES_DAYS - 1));
    // A person ahead of Lagos can already have tomorrow's day: it counts as today.
    const until = addDays(today, 1);

    const [users, active, circles, prayer, reports, signups, daily, streaks] =
      await Promise.all([
        this.prisma.$queryRaw<
          {
            total: bigint;
            suspended: bigint;
            today: bigint;
            days7: bigint;
            days30: bigint;
          }[]
        >`
          SELECT count(*) AS total,
                 count(*) FILTER (WHERE "suspendedAt" IS NOT NULL) AS suspended,
                 count(*) FILTER (WHERE day >= ${today}::date) AS today,
                 count(*) FILTER (WHERE day >= ${from7}::date) AS days7,
                 count(*) FILTER (WHERE day >= ${from30}::date) AS days30
          FROM (
            SELECT "suspendedAt",
                   ("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${zone})::date AS day
            FROM "User" WHERE "staffRole" IS NULL
          ) u`,
        this.prisma.$queryRaw<
          { today: bigint; days7: bigint; days30: bigint }[]
        >`
          SELECT count(DISTINCT t."userId") FILTER (WHERE t."localDate" >= ${today}::date) AS today,
                 count(DISTINCT t."userId") FILTER (WHERE t."localDate" >= ${from7}::date) AS days7,
                 count(DISTINCT t."userId") AS days30
          FROM "DayTrack" t
          JOIN "User" u ON u.id = t."userId" AND u."staffRole" IS NULL
          WHERE t."localDate" BETWEEN ${from30}::date AND ${until}::date`,
        this.prisma.$queryRaw<{ total: bigint; active: bigint }[]>`
          SELECT count(*) AS total,
                 count(*) FILTER (WHERE EXISTS (
                   SELECT 1 FROM "CircleMember" m
                   JOIN "DayTrack" t ON t."userId" = m."userId"
                     AND t."localDate" BETWEEN ${from7}::date AND ${until}::date
                   WHERE m."circleId" = c.id AND m."leftAt" IS NULL
                 )) AS active
          FROM "Circle" c WHERE c."deletedAt" IS NULL`,
        this.prisma.$queryRaw<
          {
            sessions7: bigint;
            minutes7: bigint | null;
            sessions30: bigint;
            minutes30: bigint | null;
          }[]
        >`
          SELECT count(*) FILTER (WHERE p."localDate" >= ${from7}::date) AS sessions7,
                 sum(p.minutes) FILTER (WHERE p."localDate" >= ${from7}::date) AS minutes7,
                 count(*) AS sessions30,
                 sum(p.minutes) AS minutes30
          FROM "PrayerSession" p
          JOIN "User" u ON u.id = p."userId" AND u."staffRole" IS NULL
          WHERE p."finishedAt" IS NOT NULL
            AND p."localDate" BETWEEN ${from30}::date AND ${until}::date`,
        this.prisma.$queryRaw<{ open: bigint; items: bigint }[]>`
          SELECT count(*) AS open,
                 count(DISTINCT ("targetType", "targetId")) AS items
          FROM "Report" WHERE status = 'OPEN'`,
        this.prisma.$queryRaw<{ day: Date; n: bigint }[]>`
          SELECT ("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${zone})::date AS day,
                 count(*) AS n
          FROM "User"
          WHERE "staffRole" IS NULL
            AND "createdAt" >= ${new Date(now.getTime() - (OVERVIEW_SERIES_DAYS + 1) * 86_400_000)}
          GROUP BY 1`,
        this.prisma.$queryRaw<{ day: Date; n: bigint }[]>`
          SELECT t."localDate" AS day, count(DISTINCT t."userId") AS n
          FROM "DayTrack" t
          JOIN "User" u ON u.id = t."userId" AND u."staffRole" IS NULL
          WHERE t."localDate" BETWEEN ${from30}::date AND ${today}::date
          GROUP BY 1`,
        this.prisma.$queryRaw<{ going: bigint }[]>`
          SELECT count(*) AS going
          FROM "UserEngagement" e
          JOIN "User" u ON u.id = e."userId" AND u."staffRole" IS NULL
          WHERE e.streak > 0`,
      ]);
    const segments = await this.engagement.segmentCounts({
      excludeStaff: true,
    });

    const signupsOn = new Map(
      signups.map((r) => [localDateFromDb(r.day), n(r.n)]),
    );
    const activeOn = new Map(
      daily.map((r) => [localDateFromDb(r.day), n(r.n)]),
    );
    const series = Array.from({ length: OVERVIEW_SERIES_DAYS }, (_, i) => {
      const day = addDays(from30, i);
      return {
        day,
        signups: signupsOn.get(day) ?? 0,
        active: activeOn.get(day) ?? 0,
      };
    });

    const u = users[0];
    const a = active[0];
    const p = prayer[0];
    return {
      computedAt: now.toISOString(),
      cached: false,
      timezone: zone,
      today,
      users: {
        total: n(u?.total),
        suspended: n(u?.suspended),
        new: { today: n(u?.today), days7: n(u?.days7), days30: n(u?.days30) },
      },
      active: {
        today: n(a?.today),
        days7: n(a?.days7),
        days30: n(a?.days30),
      },
      segments: {
        counts: segments.counts,
        total: segments.total,
        computedAt: segments.computedAt?.toISOString() ?? null,
      },
      streaks: { going: n(streaks[0]?.going) },
      circles: { total: n(circles[0]?.total), active: n(circles[0]?.active) },
      prayer: {
        days7: { sessions: n(p?.sessions7), minutes: n(p?.minutes7) },
        days30: { sessions: n(p?.sessions30), minutes: n(p?.minutes30) },
      },
      reports: { open: n(reports[0]?.open), openItems: n(reports[0]?.items) },
      series,
    };
  }
}
