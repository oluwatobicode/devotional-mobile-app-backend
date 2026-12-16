import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { DecryptionError } from '../../common/crypto/aes-gcm';
import { ERROR } from '../../common/constants/messages.config';
import { CryptoService } from '../../common/crypto/crypto.service';
import type { UserKey } from '../../common/crypto/user-key';
import { AppException } from '../../common/errors/app.exception';
import { localDateFromDb, localToday } from '../../common/utils/dates';
import { Prisma, Track } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  type ApplyContext,
  type ApplyOutcome,
  type PreparedChange,
  type PulledRow,
  REJECTION,
  type RejectionCode,
  type UserKeySource,
} from './appliers/applier';
import { APPLIERS, APPLIER_BY_TYPE } from './appliers';
import { BoardService } from '../circles/board/board.service';
import type { PushBody, PullQuery } from './dto/sync.dto';
import { doneByDay, streakSummaryInZone, type StreakSummary } from './streak';
import { SYNC_CLOCK, type SyncClock } from './sync.clock';
import type {
  PullResult,
  PushResult,
  SyncRejection,
} from '../../types/sync.types';

/**
 * A push of 500 changes runs in one transaction; it may also wait for the user's lock
 * while another phone's push finishes. Prisma's default (5 s) is too short for that.
 */
export const PUSH_TRANSACTION = { maxWait: 10_000, timeout: 60_000 };

/**
 * The first sign-in upload (block 3.5) stays open this long after its first push, so an upload
 * split into several pushes of 500 (or retried, or sent from two phones) all goes through.
 */
export const IMPORT_WINDOW_MS = 60 * 60_000;

/**
 * The first sign-in upload is only for a user's first days on the server: an import push more
 * than this long after `User.createdAt` is refused with 409 `IMPORT_WINDOW_CLOSED`, so nobody can
 * backfill a lost streak months later by sending the header.
 */
export const IMPORT_MAX_ACCOUNT_AGE_MS = 30 * 24 * 3600_000;

/** The user's data key doesn't unwrap during a push: private changes are refused one by one. */
class KeyUnavailableError extends Error {
  constructor() {
    super('The user data key is unavailable');
    this.name = 'KeyUnavailableError';
  }
}

/** How a push was sent. `importing`: `X-Sync-Import: initial`, the first sign-in upload. */
export interface PushOptions {
  importing: boolean;
}

/** The daily plan for a user with no Preferences row (the app's default). Also used by the engagement job. */
export const DEFAULT_PLAN: Track[] = [Track.BIBLE, Track.PRAYER];

/**
 * Sync push and pull (backend.md section 3).
 *
 * **Push** is one transaction holding the user's sync lock. Each change is applied inside
 * its own savepoint, so a change that is refused (or hits a database error such as a
 * clashing id) is rolled back alone and the rest still apply. One transaction rather than
 * one per change: the lock is taken once, the whole push commits together (a crash
 * half-way leaves nothing; the phone's retry is harmless because every applier is
 * idempotent), and the `rev` and `streak` returned are read in the same transaction, so
 * they describe exactly what was committed.
 *
 * **Pull** reads in one REPEATABLE READ transaction (one snapshot for the page). It needs
 * no lock: every writer of a user's synced rows takes that user's lock before its `rev`s
 * are drawn and keeps it until commit, so any write that is still in flight will commit
 * with a `rev` higher than every committed row of that user. A pull that has passed rev N
 * can therefore never later find a committed row of this user below N. Writers that skip
 * `withUserSyncLock` would break this.
 */
@Injectable()
export class SyncService {
  private readonly logger = new Logger('SyncPush');

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    @Inject(SYNC_CLOCK) private readonly clock: SyncClock,
    private readonly boards: BoardService,
  ) {}

  async push(
    userId: string,
    body: PushBody,
    { importing }: PushOptions = { importing: false },
  ): Promise<PushResult> {
    const now = this.clock();
    let boardChanged = false;
    const result = await this.prisma.withUserSyncLock(
      userId,
      async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { timezone: true, localImportAt: true, createdAt: true },
        });
        if (!user) {
          throw new AppException(
            HttpStatus.UNAUTHORIZED,
            ERROR.ACCOUNT_NOT_FOUND,
          );
        }
        if (importing) {
          await this.openImport(tx, userId, user, now, body.changes.length);
        }
        const ctx: ApplyContext = {
          tx,
          userId,
          now,
          today: localToday(user.timezone, now),
          userKey: this.pushKeyLoader(userId, tx),
          importing,
          boardChanged: () => {
            boardChanged = true;
          },
        };

        let applied = 0;
        const rejected: SyncRejection[] = [];
        for (const index of applyOrder(body.changes, importing)) {
          const raw = body.changes[index];
          const result = await this.applyOne(ctx, raw);
          if (result.outcome.ok) {
            applied++;
          } else {
            const { reason } = result.outcome;
            rejected.push({
              index,
              type: result.type,
              id: result.id,
              reason,
              message: result.message ?? REJECTION[reason].message,
            });
          }
        }

        rejected.sort((a, b) => a.index - b.index);
        return {
          applied,
          rejected,
          rev: await this.latestRev(tx, userId),
          streak: await this.streak(tx, userId, user.timezone, now),
        };
      },
      PUSH_TRANSACTION,
    );
    // After the commit, so a board read in between can't cache the old state again (4.6).
    if (boardChanged) await this.boards.userChanged(userId);
    return result;
  }

  async pull(
    userId: string,
    { since, limit, full }: PullQuery,
  ): Promise<PullResult> {
    return this.prisma.$transaction(
      async (tx) => {
        // Deletes this phone may not have pulled were purged: it starts again from 0. Not for
        // the pages of a pull that started at 0 (`full`): those cursors are below the purge
        // too, and the phone is already getting everything.
        const purge = await tx.syncPurge.findUnique({
          where: { userId },
          select: { purgedRev: true },
        });
        const purgedRev = purge?.purgedRev ?? 0n;
        if (!full && since > 0n && since < purgedRev) {
          return { changes: [], rev: '0', hasMore: true, resync: true };
        }

        const heads = await tx.$queryRaw<{ t: string; rev: bigint }[]>(
          pullHeadsSql(userId, since, limit + 1),
        );
        const page = heads.slice(0, limit);

        const revsByType = new Map<string, bigint[]>();
        for (const { t, rev } of page) {
          const list = revsByType.get(t) ?? [];
          list.push(BigInt(rev));
          revsByType.set(t, list);
        }
        const userKey = this.keyLoader(userId, tx);
        const rows: PulledRow[] = [];
        for (const [type, revs] of revsByType) {
          rows.push(
            ...(await APPLIER_BY_TYPE.get(type)!.load(
              tx,
              userId,
              revs,
              userKey,
            )),
          );
        }
        rows.sort((a, b) => (a.rev < b.rev ? -1 : a.rev > b.rev ? 1 : 0));

        const last = page.at(-1);
        const hasMore = heads.length > limit;
        let cursor = last ? BigInt(last.rev) : since;
        // On the last page the phone has every row this user still has, so it can move past the
        // purged revs (any write still in flight commits above them, see the class comment).
        // Without this, a user whose latest row was a purged tombstone would resync forever.
        if (!hasMore && cursor < purgedRev) cursor = purgedRev;
        return {
          changes: rows.map(({ rev, change }) => ({
            type: change.type,
            op: change.op,
            rev: rev.toString(),
            data: change.data,
          })),
          rev: cursor.toString(),
          hasMore,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * The first sign-in upload (`X-Sync-Import: initial`) is allowed once per user, in the
   * account's first 30 days: its first push with changes stamps `User.localImportAt` (in this
   * push's transaction, under the user's lock, so two phones uploading at once can't both be
   * "first"), and further import pushes are taken for `IMPORT_WINDOW_MS` after that, for an
   * upload split into several pushes. An import push with no changes doesn't stamp, so an empty
   * upload can't use up the window. Refused before anything is applied, whole, with 409:
   * `IMPORT_ALREADY_DONE` after the hour, `IMPORT_WINDOW_CLOSED` (no import yet) more than 30
   * days after sign-up. Either way the phone sends its changes as normal pushes instead.
   */
  private async openImport(
    tx: Prisma.TransactionClient,
    userId: string,
    user: { localImportAt: Date | null; createdAt: Date },
    now: Date,
    changeCount: number,
  ): Promise<void> {
    const { localImportAt, createdAt } = user;
    if (localImportAt) {
      if (now.getTime() - localImportAt.getTime() > IMPORT_WINDOW_MS) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.IMPORT_ALREADY_DONE);
      }
      return;
    }
    if (now.getTime() - createdAt.getTime() > IMPORT_MAX_ACCOUNT_AGE_MS) {
      throw new AppException(HttpStatus.CONFLICT, ERROR.IMPORT_WINDOW_CLOSED);
    }
    if (changeCount === 0) return;
    await tx.user.update({
      where: { id: userId },
      data: { localImportAt: now },
    });
  }

  /**
   * The user's data key for one push or pull: loaded on first use (only private types need
   * it), on that transaction's connection, then reused for every row.
   */
  private keyLoader(
    userId: string,
    tx: Prisma.TransactionClient,
  ): UserKeySource {
    let key: Promise<UserKey> | undefined;
    return () => (key ??= this.crypto.forUser(userId, tx));
  }

  /**
   * As `keyLoader`, for a push: a key that doesn't unwrap becomes `KeyUnavailableError`, which
   * refuses each private change on its own (`KEY_UNAVAILABLE`) while public ones still apply.
   * Logged once per push, by user id and error class only.
   */
  private pushKeyLoader(
    userId: string,
    tx: Prisma.TransactionClient,
  ): UserKeySource {
    let key: Promise<UserKey> | undefined;
    return () =>
      (key ??= this.crypto.forUser(userId, tx).catch((err: unknown) => {
        if (!(err instanceof DecryptionError)) throw err;
        this.logger.error(
          `Data key of user ${userId} unavailable for a push: ${err.name}`,
        );
        throw new KeyUnavailableError();
      }));
  }

  /** Applies one raw change in a savepoint; refusals and failures roll back only this change. */
  private async applyOne(
    ctx: ApplyContext,
    raw: unknown,
  ): Promise<{
    type: string | null;
    id: string | null;
    outcome: ApplyOutcome;
    message?: string;
  }> {
    const type =
      raw && typeof raw === 'object' && 'type' in raw ? raw.type : undefined;
    const typeName = typeof type === 'string' ? type : null;
    const refuse = (
      reason: RejectionCode,
      id: string | null = null,
      message?: string,
    ) => ({
      type: typeName,
      id,
      outcome: { ok: false, reason } as ApplyOutcome,
      message,
    });

    if (typeName === null) return refuse('VALIDATION_FAILED');
    const applier = APPLIER_BY_TYPE.get(typeName);
    if (!applier) return refuse('UNKNOWN_CHANGE_TYPE');

    const prepared = applier.prepare(raw);
    if ('invalid' in prepared) {
      return refuse('VALIDATION_FAILED', null, prepared.invalid);
    }
    return {
      type: typeName,
      id: prepared.key,
      outcome: await this.inSavepoint(ctx, prepared),
    };
  }

  /**
   * Runs one change in a savepoint. Database errors that belong to this change alone are rolled
   * back alone:
   * - P2002 (a unique key taken between the applier's check and its insert): `ID_TAKEN`;
   * - P2025 (the row the applier read was gone when it wrote: the cleanup job purged an old
   *   tombstone in between; cleanup takes no user lock): the change is applied once more from
   *   the start, which now finds no row and creates it, as it would have a moment later;
   * - the user's data key not unwrapping: `KEY_UNAVAILABLE` (private changes only).
   * Anything else fails the push (500), and the phone retries it whole.
   */
  private async inSavepoint(
    ctx: ApplyContext,
    change: PreparedChange,
    retried = false,
  ): Promise<ApplyOutcome> {
    const { tx } = ctx;
    await tx.$executeRawUnsafe('SAVEPOINT sync_change');
    let outcome: ApplyOutcome;
    try {
      outcome = await change.apply(ctx);
    } catch (err) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT sync_change');
      if (err instanceof KeyUnavailableError) {
        return { ok: false, reason: 'KEY_UNAVAILABLE' };
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        if (err.code === 'P2002') return { ok: false, reason: 'ID_TAKEN' };
        if (err.code === 'P2025' && !retried) {
          await tx.$executeRawUnsafe('RELEASE SAVEPOINT sync_change');
          return this.inSavepoint(ctx, change, true);
        }
      }
      throw err;
    }
    await tx.$executeRawUnsafe(
      outcome.ok
        ? 'RELEASE SAVEPOINT sync_change'
        : 'ROLLBACK TO SAVEPOINT sync_change',
    );
    return outcome;
  }

  /** The highest `rev` among this user's rows in every table sync reads ("0" if none). */
  private async latestRev(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<string> {
    const maxes = APPLIERS.map(
      (a) =>
        Prisma.sql`(SELECT max(rev) FROM ${Prisma.raw(`"${a.table}"`)} WHERE "userId" = ${userId})`,
    );
    const [row] = await tx.$queryRaw<{ rev: string | null }[]>`
      SELECT GREATEST(${Prisma.join(maxes)})::text AS rev`;
    return row?.rev ?? '0';
  }

  private async streak(
    tx: Prisma.TransactionClient,
    userId: string,
    timeZone: string,
    now: Date,
  ): Promise<StreakSummary> {
    const prefs = await tx.preferences.findUnique({
      where: { userId },
      select: { tracks: true },
    });
    const days = await tx.dayTrack.findMany({
      where: { userId },
      select: { localDate: true, track: true },
    });
    const graces = await tx.graceDay.findMany({
      where: { userId },
      select: { localDate: true },
    });
    return streakSummaryInZone(
      {
        plan: prefs?.tracks ?? DEFAULT_PLAN,
        done: doneByDay(
          days.map((d) => ({
            localDate: localDateFromDb(d.localDate),
            track: d.track,
          })),
        ),
        graceUsed: graces.map((g) => localDateFromDb(g.localDate)),
      },
      timeZone,
      now,
    );
  }
}

/**
 * The order a push's changes are applied in (as indexes into `changes`). A normal push keeps the
 * phone's order. An import applies its grace days in date order (each takes the slot of a grace
 * day in the batch; everything else keeps its place): the monthly limit is checked against the
 * grace days already saved, and the app spent them in date order, so this gives the same answer
 * whatever order the phone listed its history in. Rejections still report the original index.
 */
export function applyOrder(changes: unknown[], importing: boolean): number[] {
  const order = changes.map((_, i) => i);
  if (!importing) return order;
  const graceSlots = order.filter((i) => graceDate(changes[i]) !== undefined);
  const byDate = [...graceSlots].sort((a, b) => {
    const da = graceDate(changes[a])!;
    const db = graceDate(changes[b])!;
    return da < db ? -1 : da > db ? 1 : a - b;
  });
  graceSlots.forEach((slot, k) => (order[slot] = byDate[k]));
  return order;
}

/** A pushed grace day's `localDate`, as sent (undefined for anything else). */
function graceDate(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { type, data } = raw as { type?: unknown; data?: unknown };
  if (type !== 'graceDay' || !data || typeof data !== 'object')
    return undefined;
  const { localDate } = data as { localDate?: unknown };
  return typeof localDate === 'string' ? localDate : undefined;
}

/**
 * The next `limit` (type, rev) pairs of this user's rows after `since`, across every synced
 * table sync reads, in `rev` order. Each branch uses the table's (userId, rev) index and stops
 * at `limit`, so the merge never reads more than it returns. `rev` is unique across the whole
 * database (one sequence), so paging by it never repeats or skips a row.
 */
function pullHeadsSql(
  userId: string,
  since: bigint,
  limit: number,
): Prisma.Sql {
  const branches = APPLIERS.map(
    (a) => Prisma.sql`(
      SELECT ${a.type}::text AS t, rev FROM ${Prisma.raw(`"${a.table}"`)}
      WHERE "userId" = ${userId} AND rev > ${since.toString()}::bigint
      ORDER BY rev LIMIT ${limit}
    )`,
  );
  return Prisma.sql`
    SELECT t, rev FROM (${Prisma.join(branches, ' UNION ALL ')}) AS heads
    ORDER BY rev LIMIT ${limit}`;
}
