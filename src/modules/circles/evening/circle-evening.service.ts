import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  type Board,
  type BoardMember,
  BoardService,
} from '../board/board.service';
import {
  EVENING_LOCAL_HOUR,
  challengeOver,
  localHour,
  zonesAtHour,
} from './evening-zones';

/** The job's "now". A provider so tests can pin it; everywhere else the real clock. */
export const EVENING_CLOCK = Symbol('EVENING_CLOCK');
export type EveningClock = () => Date;
export const systemEveningClock: EveningClock = () => new Date();

/** Members read per page (each page is one member query and one board query). */
export const EVENING_PAGE_SIZE = 500;

/**
 * How long a member's "sent tonight" claim is kept in Redis. The key holds the local day, so
 * the TTL only has to outlive that day (at most ~26 hours away) plus any retry.
 */
export const EVENING_CLAIM_TTL_SECONDS = 48 * 3600;

/** Redis key (under `lamba:`) claiming one member's evening push for one circle and local day. */
export const eveningClaimKey = (
  circleId: string,
  userId: string,
  day: string,
): string => `circle-evening:${circleId}:${userId}:${day}`;

export interface EveningResult {
  /** Stored time zones in the 23:00 hour now. */
  zones: number;
  /** Members read (switch on, doer, has a device, in one of those zones). */
  candidates: number;
  /** Already done or covered today: nothing sent. */
  done: number;
  /** Not done, but nobody in that circle is done yet today (0 of N): nothing sent. */
  nobodyDone: number;
  /** Not done, but the circle's challenge ended before their today: nothing sent. */
  challengeOver: number;
  /** Pushes queued (`PushOutbox` rows). */
  queued: number;
  /** Already sent to them for that circle today (a second run or a retry). */
  alreadySent: number;
  /** Circles whose push couldn't be queued (the job fails and BullMQ retries them). */
  failedCircles: number;
}

/** One member the job might write to. */
interface Candidate {
  circleId: string;
  circleName: string;
  userId: string;
  /** The circle's challenge length (`Challenge.days`); null with no challenge. */
  challengeDays: number | null;
}

/**
 * The circle evening summary (block 4.9, backend.md §14 `circle-evening`): once an hour, every
 * member whose own clock (`User.timezone`) is in the 23:00 hour ("end of day"), who turned the
 * circle's "evening" switch on, is a doer and isn't done or covered today gets "3 of 5 done, your
 * turn" (`circleEvening`, push only) for that circle. Nothing is sent for a circle where nobody
 * is done yet (0 of N), or once the circle's challenge is past its last day on the member's own
 * calendar (`challengeOver`). One push per circle: someone in three circles
 * can get three, each with that circle's count and link.
 *
 * **Scale.** It never reads every user: one query lists the distinct time zones of members who
 * could get it, the ones at 23:xx are picked in code (`zonesAtHour`), then only members in
 * those zones are paged through (keyset on circle and user). Each page's boards come from one
 * `computeBoards` call over all its circles. Members whose "Circle activity" switch is off, or
 * who have no device, are left out in SQL: the worker would only skip them.
 *
 * **Exactly once** per member, circle and local day, however often it runs (a retry, a second
 * worker, a run started by hand): before queuing, each member is claimed in Redis with
 * `SET NX` on `circle-evening:{circleId}:{userId}:{day}` (48 h TTL); only claimed members are
 * queued, in one transaction per circle through `notify` (4.3). If the transaction fails the
 * claims are released and the job fails, so BullMQ retries it. A worker that dies between the
 * claim and the commit loses that member's push for the night (never sends it twice). The outbox
 * row also carries `batchKey = evening:{circleId}:{day}`, so a duplicate while the first is still
 * waiting would merge into it (the partial unique index on PENDING rows).
 *
 * **Counting** is the board's (4.6): the circle's challenge track, or Prayer when the circle
 * has no challenge (the app's `trackForChallenge(null)`, what its board shows); done counts
 * covered members; supporters are neither counted nor written to.
 */
@Injectable()
export class CircleEveningService {
  private readonly logger = new Logger('CircleEvening');
  /** Members per page; tests lower it to cover paging. */
  pageSize = EVENING_PAGE_SIZE;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly boards: BoardService,
    private readonly notifications: NotificationsService,
    @Inject(EVENING_CLOCK) private readonly clock: EveningClock,
  ) {}

  async run(now: Date = this.clock()): Promise<EveningResult> {
    const result: EveningResult = {
      zones: 0,
      candidates: 0,
      done: 0,
      nobodyDone: 0,
      challengeOver: 0,
      queued: 0,
      alreadySent: 0,
      failedCircles: 0,
    };
    const zones = zonesAtHour(await this.zonesInUse(), now);
    result.zones = zones.length;
    let failure: Error | null = null;

    let after: Candidate | null = null;
    while (zones.length) {
      const page = await this.candidates(zones, after);
      if (!page.length) break;
      after = page[page.length - 1];
      result.candidates += page.length;

      const byCircle = new Map<string, Candidate[]>();
      for (const row of page) {
        const list = byCircle.get(row.circleId) ?? [];
        list.push(row);
        byCircle.set(row.circleId, list);
      }
      const boards = await this.boards.computeBoards([...byCircle.keys()], now);

      for (const [circleId, rows] of byCircle) {
        const board = boards.get(circleId);
        if (!board) continue;
        const due: BoardMember[] = [];
        for (const row of rows) {
          const member = board.members.find((m) => m.userId === row.userId);
          if (!member?.counted) continue;
          if (member.doneToday) {
            result.done++;
            continue;
          }
          // The SQL matched the stored zone; the board's (normalised) zone has the last word.
          if (localHour(member.timeZone, now) !== EVENING_LOCAL_HOUR) continue;
          // "0 of 5 done" isn't a nudge anyone wants at 11 pm: the circle gets nothing.
          if (board.doneCount === 0) {
            result.nobodyDone++;
            continue;
          }
          // Past the challenge's last day on the member's own calendar (as the board counts).
          if (
            challengeOver(board.startedOn, rows[0].challengeDays, member.today)
          ) {
            result.challengeOver++;
            continue;
          }
          due.push(member);
        }
        if (!due.length) continue;
        try {
          const sent = await this.queueForCircle(
            board,
            rows[0].circleName,
            due,
            now,
          );
          result.queued += sent;
          result.alreadySent += due.length - sent;
        } catch (err) {
          result.failedCircles++;
          failure ??= err instanceof Error ? err : new Error(String(err));
          this.logger.error(
            `Evening push for circle ${circleId} failed: ${(err as Error).message}`,
          );
        }
      }
      if (page.length < this.pageSize) break;
    }

    this.logger.log(
      `Circle evening: ${result.zones} zones, ${result.candidates} members, ` +
        `${result.queued} queued, ${result.done} done, ${result.nobodyDone} in circles nobody finished, ` +
        `${result.challengeOver} past the challenge, ${result.alreadySent} already sent, ` +
        `${result.failedCircles} circles failed`,
    );
    if (failure) throw failure;
    return result;
  }

  /**
   * Claims each member in Redis, then queues the pushes for those claimed in one transaction.
   * Returns how many were queued.
   */
  private async queueForCircle(
    board: Board,
    circleName: string,
    due: BoardMember[],
    now: Date,
  ): Promise<number> {
    const keys = due.map((m) =>
      eveningClaimKey(board.circleId, m.userId, m.today),
    );
    const multi = this.redis.client.multi();
    for (const key of keys) {
      multi.set(key, '1', 'EX', EVENING_CLAIM_TTL_SECONDS, 'NX');
    }
    const replies = (await multi.exec()) ?? [];
    const claimed: BoardMember[] = [];
    let claimError: Error | null = null;
    for (const [i, member] of due.entries()) {
      const [err, reply] = replies[i] ?? [new Error('no reply'), null];
      if (err) claimError ??= err;
      else if (reply === 'OK') claimed.push(member);
    }
    if (claimError) {
      await this.release(board.circleId, claimed);
      throw claimError;
    }
    if (!claimed.length) return 0;

    // Members a day apart (+14 and −10 are both at 23:xx) get their own day in the key.
    const byDay = new Map<string, string[]>();
    for (const m of claimed) {
      byDay.set(m.today, [...(byDay.get(m.today) ?? []), m.userId]);
    }
    try {
      await this.prisma.$transaction(async (tx) => {
        for (const [day, to] of byDay) {
          await this.notifications.notify(tx, {
            kind: 'circleEvening',
            to,
            params: {
              circleId: board.circleId,
              circleName,
              done: board.doneCount,
              total: board.countedCount,
              day,
            },
            now,
          });
        }
      });
    } catch (err) {
      await this.release(board.circleId, claimed);
      throw err;
    }
    return claimed.length;
  }

  /** Gives back claims whose pushes weren't queued, so the retry can send them. */
  private async release(
    circleId: string,
    members: readonly BoardMember[],
  ): Promise<void> {
    if (!members.length) return;
    const keys = members.map((m) =>
      eveningClaimKey(circleId, m.userId, m.today),
    );
    await this.redis.client.del(...keys).catch(() => undefined);
  }

  /** The distinct stored time zones of members who could get the evening push at all. */
  private async zonesInUse(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ timezone: string }[]>`
      SELECT DISTINCT u.timezone
      FROM "CircleMember" m
      JOIN "User" u ON u.id = m."userId"
      WHERE m."notifyEvening" AND m."leftAt" IS NULL AND m.role = 'DOER'
    `;
    return rows.map((r) => r.timezone);
  }

  /** One page of members in `zones` who could get it, after `after` (circle, then user). */
  private candidates(
    zones: readonly string[],
    after: Candidate | null,
  ): Promise<Candidate[]> {
    const from = after
      ? Prisma.sql`AND (m."circleId", m."userId") > (${after.circleId}, ${after.userId})`
      : Prisma.empty;
    return this.prisma.$queryRaw<Candidate[]>`
      SELECT m."circleId", c.name AS "circleName", m."userId", ch.days AS "challengeDays"
      FROM "CircleMember" m
      JOIN "Circle" c ON c.id = m."circleId"
      LEFT JOIN "Challenge" ch ON ch.id = c."challengeId"
      JOIN "User" u ON u.id = m."userId"
      LEFT JOIN "Preferences" p ON p."userId" = m."userId"
      WHERE m."notifyEvening"
        AND m."leftAt" IS NULL
        AND m.role = 'DOER'
        AND c."deletedAt" IS NULL
        AND u.timezone IN (${Prisma.join([...zones])})
        AND p."notifyCircles" IS NOT FALSE
        AND EXISTS (SELECT 1 FROM "PushToken" t WHERE t."userId" = m."userId")
        ${from}
      ORDER BY m."circleId", m."userId"
      LIMIT ${this.pageSize}
    `;
  }
}
