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
  type LimitedSyncType,
  type PreparedChange,
  type PulledRow,
  REJECTION,
  type RejectionCode,
  SYNC_ROW_LIMITS,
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

// one push (500 changes) may wait on the user's lock; 5 s default is too short
export const PUSH_TRANSACTION = { maxWait: 10_000, timeout: 60_000 };

// import stays open this long after its first push (split or retried uploads)
export const IMPORT_WINDOW_MS = 60 * 60_000;

// refuse import 30+ days after sign-up: no backfilling a lost streak
export const IMPORT_MAX_ACCOUNT_AGE_MS = 30 * 24 * 3600_000;

// The user's data key doesn't unwrap during a push: private changes are refused one by one.
class KeyUnavailableError extends Error {
  constructor() {
    super('The user data key is unavailable');
    this.name = 'KeyUnavailableError';
  }
}

// How a push was sent. `importing`: `X-Sync-Import: initial`, the first sign-in upload.
export interface PushOptions {
  importing: boolean;
}

// daily plan with no preferences row (app default); also used by engagement
export const DEFAULT_PLAN: Track[] = [Track.BIBLE, Track.PRAYER];

// push: one tx under the user lock, savepoint per change; pull: repeatable read, no lock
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
          reserveRow: rowReserver(tx, userId),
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
        // deletes this phone missed were purged: restart from 0 (not for full pulls)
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
        // last page: move past purged revs, else a purged tombstone means endless resync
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

  // import once, in the first 30 days; first push stamps localImportAt under lock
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

  // load the data key once per push or pull, on that tx's connection
  private keyLoader(
    userId: string,
    tx: Prisma.TransactionClient,
  ): UserKeySource {
    let key: Promise<UserKey> | undefined;
    return () => (key ??= this.crypto.forUser(userId, tx));
  }

  // push key loader: unwrap failure refuses private changes only; log id + class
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

  // Applies one raw change in a savepoint; refusals and failures roll back only this change.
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

  // savepoint per change: P2002 → ID_TAKEN, P2025 → retry once, else push fails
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

  // The highest `rev` among this user's rows in every table sync reads ("0" if none).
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

// counts the user's rows of a capped type once per push (under the sync lock), then tracks new ones
export function rowReserver(
  tx: Prisma.TransactionClient,
  userId: string,
): (type: LimitedSyncType) => Promise<boolean> {
  const counts = new Map<LimitedSyncType, Promise<number>>();
  const count = (type: LimitedSyncType): Promise<number> =>
    type === 'prayerPoint'
      ? tx.prayerPoint.count({ where: { userId } })
      : tx.prayerSession.count({ where: { userId } });
  return async (type) => {
    let current = counts.get(type);
    if (!current) {
      current = count(type);
      counts.set(type, current);
    }
    const n = await current;
    if (n >= SYNC_ROW_LIMITS[type]) return false;
    counts.set(type, Promise.resolve(n + 1));
    return true;
  };
}

// import applies grace days in date order so the monthly limit matches the app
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

// A pushed grace day's `localDate`, as sent (undefined for anything else).
function graceDate(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { type, data } = raw as { type?: unknown; data?: unknown };
  if (type !== 'graceDay' || !data || typeof data !== 'object')
    return undefined;
  const { localDate } = data as { localDate?: unknown };
  return typeof localDate === 'string' ? localDate : undefined;
}

// next (type, rev) pairs after since across synced tables; rev is globally unique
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
