import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import {
  DEFAULT_TIMEZONE,
  type LocalDate,
  addDays,
  daysBetween,
  localDateFromDb,
  localDateToDb,
  localToday,
  normalizeTimeZone,
  weekStart,
} from '../../../common/utils/dates';
import {
  ChallengeKind,
  CircleRole,
  Track,
  type Prisma,
} from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { userSyncLockKey } from '../../../prisma/user-sync-lock';
import type { CircleHelp } from '../../../types/circle.types';
import { NotificationsService } from '../../notifications/notifications.service';
import { BOARD_CLOCK, type BoardClock } from '../board/board.clock';
import { DEFAULT_BOARD_TRACK } from '../board/counting-rules';
import {
  BoardService,
  type Board,
  type BoardMember,
} from '../board/board.service';
import {
  circleNotFound,
  type CircleMembership,
} from '../guards/circle-member.guard';
import { memberInTx } from '../shared-access';
import type { GapInput, NudgeInput } from './help.dto';

const fail = (status: HttpStatus, error: (typeof ERROR)[keyof typeof ERROR]) =>
  new AppException(status, error);

const memberNotFound = () => fail(HttpStatus.NOT_FOUND, ERROR.MEMBER_NOT_FOUND);

/** The caller's local today (their `User.timezone`, Lagos when unset or unknown). */
const todayIn = (timeZone: string | null, now: Date): LocalDate =>
  localToday(normalizeTimeZone(timeZone) ?? DEFAULT_TIMEZONE, now);

/**
 * Inside a nudge or cover transaction, after the circle's lock (and the session's, for a
 * cover): takes the member's **sync lock**, then reads again whether they are done on their
 * `today` on the circle's track (the board's rule: the challenge's track, Prayer with no
 * challenge, only from the challenge's first day) or already covered in this circle.
 *
 * Why the sync lock and not only a re-read: a sync push writes `DayTrack` under that lock, so
 * without it a push could still commit between this read and the commit (READ COMMITTED).
 * Holding it, a push that already committed is seen, and one that hasn't waits for this
 * transaction. `notify` takes the same lock a moment later anyway (advisory locks are
 * re-entrant), so the lock set and its order (circle, then session, then sync locks) don't
 * change; it is only held a few statements longer. Covers are written under the circle's
 * row lock, which both callers hold (`FOR UPDATE` / `FOR SHARE`), so that read is stable.
 */
async function assertStillNeedsHelp(
  tx: Prisma.TransactionClient,
  circleId: string,
  memberId: string,
  today: LocalDate,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(memberId)}))`;
  const day = localDateToDb(today);
  const rows = await tx.$queryRaw<{ done: boolean; covered: boolean }[]>`
    SELECT
      EXISTS (
        SELECT 1 FROM "DayTrack" d
        WHERE d."userId" = ${memberId}
          AND d."localDate" = ${day}::date
          AND d.track = COALESCE(ch.track, ${DEFAULT_BOARD_TRACK}::"Track")
          AND (c."challengeId" IS NULL
            OR d."localDate" >= COALESCE(c."challengeStartOn", c."createdAt"::date))
      ) AS done,
      EXISTS (
        SELECT 1 FROM "GapCover" g
        WHERE g."circleId" = c.id AND g."forUserId" = ${memberId}
          AND g."forLocalDate" = ${day}::date
      ) AS covered
    FROM "Circle" c
    LEFT JOIN "Challenge" ch ON ch.id = c."challengeId"
    WHERE c.id = ${circleId}`;
  const r = rows[0];
  if (!r) throw circleNotFound();
  if (r.done) throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_ALREADY_DONE);
  if (r.covered) throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_ALREADY_COVERED);
}

/**
 * Nudges and stand in the gap (block 4.7, backend.md §5 items 4 and 6, §8).
 *
 * Who can be helped is the board's rule, the same one the app's `needsHelp` uses: another
 * member (`NOT_FOR_YOURSELF`), a doer (`MEMBER_NOT_DOER`), not done on their own today
 * (`MEMBER_ALREADY_DONE`) and not covered today (`MEMBER_ALREADY_COVERED`). Read from a fresh
 * board (one query, never the cache) before the transaction; the transaction re-reads both
 * memberships under the circle's row lock, then takes the member's sync lock and re-reads
 * done and covered (`assertStillNeedsHelp`), so a session synced in between is never covered.
 *
 * **Nudge:** one per sender, person, circle and day, the **sender's** local day (the unique
 * key on `Nudge`; the app's `useNudgedToday` is the sender's day too). A second one is
 * `409 NUDGE_ALREADY_SENT`. Tells the member (`nudge`; the push respects their `notifyNudges`).
 *
 * **Gap cover:** the caller's own finished prayer session from the caller's today; one
 * session covers once (anywhere); one cover per member per day, `forLocalDate` = the
 * **covered member's** today (the board compares it with their day); at most
 * `Circle.standInGapPerWeek` covers by the caller in the circle per week (Monday to Sunday,
 * the caller's calendar, `weekStart`). Tells the member (`gapCover`), then clears the board.
 *
 * **Locks instead of SERIALIZABLE** (same reasoning as 4.5's join): the circle's row
 * `FOR UPDATE` serializes every cover in the circle, so the weekly count and the
 * one-per-member-per-day check can't both pass for two covers at once; the session's row
 * `FOR UPDATE` serializes covers using one session in different circles. No retry loop, a
 * deterministic outcome, and the order matches the rest of circles: the circle, then the
 * session (the caller's own row), then the member's sync lock (`assertStillNeedsHelp`, the
 * same one `notify` takes).
 */
@Injectable()
export class CircleHelpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly boards: BoardService,
    @Inject(BOARD_CLOCK) private readonly clock: BoardClock,
  ) {}

  async nudge(m: CircleMembership, input: NudgeInput): Promise<void> {
    const { circleId, userId } = m;
    const now = this.clock();
    const { board, target } = await this.needsHelp(m, input.memberId, now);

    await this.prisma.$transaction(async (tx) => {
      const me = await memberInTx(tx, circleId, userId);
      const still = await tx.circleMember.findFirst({
        where: { circleId, userId: target.userId, leftAt: null },
        select: { role: true },
      });
      if (!still) throw memberNotFound();
      if (still.role !== CircleRole.DOER) {
        throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_NOT_DOER);
      }
      // She may have finished (or been covered) since the board was read.
      await assertStillNeedsHelp(tx, circleId, target.userId, target.today);
      const { count } = await tx.nudge.createMany({
        data: [
          {
            circleId,
            fromUserId: userId,
            toUserId: target.userId,
            localDate: localDateToDb(todayIn(me.timeZone, now)),
          },
        ],
        skipDuplicates: true,
      });
      if (!count) throw fail(HttpStatus.CONFLICT, ERROR.NUDGE_ALREADY_SENT);

      const circle = await tx.circle.findUniqueOrThrow({
        where: { id: circleId },
        select: {
          challengeMinutes: true,
          challenge: { select: { kind: true, days: true, minutes: true } },
        },
      });
      const ch = circle.challenge;
      const day =
        ch && board.startedOn
          ? Math.min(
              ch.days,
              Math.max(1, daysBetween(board.startedOn, target.today) + 1),
            )
          : undefined;
      const minutes =
        ch?.kind === ChallengeKind.PRAYER
          ? (circle.challengeMinutes ?? ch.minutes ?? undefined)
          : undefined;
      await this.notifications.notify(tx, {
        kind: 'nudge',
        to: target.userId,
        now,
        params: {
          circleId,
          circleName: me.circleName,
          from: { id: userId, name: me.userName },
          ...(day !== undefined && { day }),
          ...(minutes !== undefined && { minutes }),
          ...(board.track === Track.BIBLE && { reading: true }),
        },
      });
    });
  }

  async cover(m: CircleMembership, input: GapInput): Promise<void> {
    const { circleId, userId } = m;
    const now = this.clock();
    const { target } = await this.needsHelp(m, input.memberId, now);

    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        { name: string; standInGapPerWeek: number }[]
      >`
        SELECT name, "standInGapPerWeek" FROM "Circle"
        WHERE id = ${circleId} AND "deletedAt" IS NULL FOR UPDATE`;
      if (locked.length !== 1) throw circleNotFound();
      const members = await tx.circleMember.findMany({
        where: {
          circleId,
          userId: { in: [userId, target.userId] },
          leftAt: null,
        },
        select: {
          userId: true,
          role: true,
          user: { select: { name: true, timezone: true } },
        },
      });
      const me = members.find((x) => x.userId === userId);
      const them = members.find((x) => x.userId === target.userId);
      if (!me) throw circleNotFound();
      if (!them) throw memberNotFound();
      if (them.role !== CircleRole.DOER) {
        throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_NOT_DOER);
      }

      const myToday = todayIn(me.user.timezone, now);
      const forLocalDate = todayIn(them.user.timezone, now);

      // The caller's own session (another person's id simply isn't found).
      const rows = await tx.$queryRaw<
        { localDate: Date; finishedAt: Date | null }[]
      >`
        SELECT "localDate", "finishedAt" FROM "PrayerSession"
        WHERE "userId" = ${userId} AND id = ${input.sessionId} FOR UPDATE`;
      const s = rows[0];
      if (!s) throw fail(HttpStatus.NOT_FOUND, ERROR.SESSION_NOT_FOUND);
      if (!s.finishedAt) {
        throw fail(HttpStatus.CONFLICT, ERROR.SESSION_NOT_FINISHED);
      }
      if (localDateFromDb(s.localDate) !== myToday) {
        throw fail(HttpStatus.CONFLICT, ERROR.SESSION_NOT_TODAY);
      }

      const used = await tx.gapCover.findUnique({
        where: {
          byUserId_sessionId: { byUserId: userId, sessionId: input.sessionId },
        },
        select: { id: true },
      });
      if (used) throw fail(HttpStatus.CONFLICT, ERROR.SESSION_ALREADY_USED);

      // Done or covered since the board was read: refused like a cover asked a moment later.
      await assertStillNeedsHelp(tx, circleId, target.userId, forLocalDate);

      const week = localDateToDb(weekStart(myToday));
      const thisWeek = await tx.gapCover.count({
        where: { circleId, byUserId: userId, weekStart: week },
      });
      if (thisWeek >= locked[0].standInGapPerWeek) {
        throw fail(HttpStatus.CONFLICT, ERROR.GAP_LIMIT_REACHED);
      }

      await tx.gapCover.create({
        data: {
          circleId,
          byUserId: userId,
          forUserId: target.userId,
          forLocalDate: localDateToDb(forLocalDate),
          weekStart: week,
          sessionId: input.sessionId,
        },
        select: { id: true },
      });
      await this.notifications.notify(tx, {
        kind: 'gapCover',
        to: target.userId,
        now,
        params: { circleId, from: { id: userId, name: me.user.name } },
      });
    });

    // After the commit (4.6): the cover shows at once, not after the 60 s cache.
    await this.boards.circleChanged(circleId);
  }

  /**
   * What the viewer did today in each circle (`Circle.nudgedToday`, `Circle.gaps`): two
   * queries for any number of circles. `boards` gives each member's today (a cover counts
   * for the covered member's day).
   */
  async forViewer(
    viewerId: string,
    timeZone: string | null,
    circles: readonly { id: string; standInGapPerWeek: number }[],
    boards: ReadonlyMap<string, Board>,
    now: Date = this.clock(),
  ): Promise<Map<string, CircleHelp>> {
    const out = new Map<string, CircleHelp>();
    if (!circles.length) return out;
    const today = todayIn(timeZone, now);
    const monday = localDateToDb(weekStart(today));
    const ids = circles.map((c) => c.id);
    const [nudges, covers] = await Promise.all([
      this.prisma.nudge.findMany({
        where: {
          fromUserId: viewerId,
          circleId: { in: ids },
          localDate: localDateToDb(today),
        },
        orderBy: { createdAt: 'asc' },
        select: { circleId: true, toUserId: true },
      }),
      this.prisma.gapCover.findMany({
        where: {
          byUserId: viewerId,
          circleId: { in: ids },
          OR: [
            { weekStart: monday },
            { forLocalDate: { gte: localDateToDb(addDays(today, -1)) } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        select: {
          circleId: true,
          forUserId: true,
          forLocalDate: true,
          weekStart: true,
        },
      }),
    ]);
    for (const c of circles) {
      const board = boards.get(c.id);
      const mine = covers.filter((g) => g.circleId === c.id);
      const usedThisWeek = mine.filter(
        (g) => g.weekStart.getTime() === monday.getTime(),
      ).length;
      out.set(c.id, {
        nudgedToday: nudges
          .filter((n) => n.circleId === c.id)
          .map((n) => n.toUserId),
        gaps: {
          coveredToday: mine
            .filter((g) => {
              const theirToday =
                board?.members.find((x) => x.userId === g.forUserId)?.today ??
                today;
              return localDateFromDb(g.forLocalDate) === theirToday;
            })
            .map((g) => g.forUserId),
          leftThisWeek: Math.max(0, c.standInGapPerWeek - usedThisWeek),
        },
      });
    }
    return out;
  }

  /** The member to help, from a fresh board; refused when the app wouldn't offer it. */
  private async needsHelp(
    m: CircleMembership,
    memberId: string,
    now: Date,
  ): Promise<{ board: Board; target: BoardMember }> {
    if (memberId === 'me' || memberId === m.userId) {
      throw fail(HttpStatus.BAD_REQUEST, ERROR.NOT_FOR_YOURSELF);
    }
    const board = await this.boards.computeBoard(m.circleId, now);
    if (!board) throw circleNotFound();
    const target = board.members.find((x) => x.userId === memberId);
    if (!target) throw memberNotFound();
    if (!target.counted) throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_NOT_DOER);
    if (target.done) throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_ALREADY_DONE);
    if (target.covered) {
      throw fail(HttpStatus.CONFLICT, ERROR.MEMBER_ALREADY_COVERED);
    }
    return { board, target };
  }
}
