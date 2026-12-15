import type { z } from 'zod';
import { ERROR } from '../../../common/constants/messages.config';
import type { UserKey } from '../../../common/crypto/user-key';
import type { LocalDate } from '../../../common/utils/dates';
import type { Prisma } from '../../../generated/prisma/client';
import { hasTimeTooFarAhead } from '../merge';

/**
 * The sync framework's one extension point. Each change type (`dayTrack`, `highlight`, …)
 * is one `SyncApplier` in this folder: its Zod schema, how a pushed change merges into
 * its table, and how its rows come back out in a pull. Adding a type means writing one
 * applier and listing it in `index.ts`; the push and pull code doesn't change.
 */

/**
 * The user's data key, loaded at most once per push or pull (on that push's or pull's
 * transaction) and only when a private type needs it. See private-text.ts.
 */
export type UserKeySource = () => Promise<UserKey>;

/** What an applier gets for one pushed change. Everything runs inside the push's transaction. */
export interface ApplyContext {
  /** The push's transaction, which holds this user's sync lock. */
  tx: Prisma.TransactionClient;
  userId: string;
  /** The server's time for this push (no pushed time is more than 5 minutes after it). */
  now: Date;
  /** The user's today in their time zone, for the date window. */
  today: LocalDate;
  /** The user's data key, for the private types' text (loaded once per push). */
  userKey: UserKeySource;
  /**
   * This push is the first sign-in upload of the phone's history (`X-Sync-Import: initial`,
   * block 3.5): days use the import date rules (`checkDayFor`), and a pushed Prayer tick needs
   * no session.
   */
  importing: boolean;
  /**
   * Call when a write changes what a circle board shows for this user: a `DayTrack` made, or
   * a prayer session finished (its minutes). The push clears the user's cached boards after
   * it commits (block 4.6). Optional so unit tests can leave it out.
   */
  boardChanged?: () => void;
}

/** Why a single change was refused. Codes and messages come from messages.config.ts. */
export const REJECTION = {
  VALIDATION_FAILED: ERROR.VALIDATION_FAILED,
  UNKNOWN_CHANGE_TYPE: ERROR.UNKNOWN_CHANGE_TYPE,
  DATE_TOO_OLD: ERROR.DATE_TOO_OLD,
  DATE_IN_FUTURE: ERROR.DATE_IN_FUTURE,
  GRACE_DAY_LIMIT: ERROR.GRACE_DAY_LIMIT,
  ID_TAKEN: ERROR.ID_TAKEN,
  UNKNOWN_SERMON: ERROR.UNKNOWN_SERMON,
  UNKNOWN_PLAN: ERROR.UNKNOWN_PLAN,
  UNKNOWN_INBOX_ITEM: ERROR.UNKNOWN_INBOX_ITEM,
  PRAYER_NEEDS_SESSION: ERROR.PRAYER_NEEDS_SESSION,
  CLOCK_AHEAD: ERROR.CLOCK_AHEAD,
  KEY_UNAVAILABLE: ERROR.KEY_UNAVAILABLE,
} as const;
export type RejectionCode = keyof typeof REJECTION;

export type ApplyOutcome = { ok: true } | { ok: false; reason: RejectionCode };
export const APPLIED: ApplyOutcome = { ok: true };
export const reject = (reason: RejectionCode): ApplyOutcome => ({
  ok: false,
  reason,
});

/** One row as a pull returns it: the same `{ type, op, data }` a push sends, plus `rev`. */
export interface PulledChange {
  type: string;
  op: 'upsert' | 'delete';
  data: Record<string, unknown>;
}
export interface PulledRow {
  rev: bigint;
  change: PulledChange;
}

/** A change as pushed: `{ type, op, data }`. */
export interface ChangeShape {
  type: string;
  op: 'upsert' | 'delete';
  data: object;
}

export interface SyncApplier<C extends ChangeShape> {
  /** The change's `type` on the wire. */
  readonly type: C['type'];
  /** The Postgres table holding these rows (has `userId` and `rev`), for pull. */
  readonly table: string;
  /** The whole change `{ type, op, data }`. Unknown keys are dropped. */
  readonly schema: z.ZodType<C>;
  /** A short id for the row, returned with a rejection (`"2026-12-13:prayer"`, `"JHN.3.16"`). */
  key(change: C): string;
  /**
   * Merges one change. Must check everything before writing (a refusal writes nothing),
   * and must not write when nothing changes: every write bumps `rev`, and pushing the
   * same batch twice must leave `rev` where it was.
   */
  apply(ctx: ApplyContext, change: C): Promise<ApplyOutcome>;
  /**
   * This user's rows with these `rev`s, as changes. Private types decrypt with `userKey`;
   * a row that can't be decrypted is left out (see private-text.ts).
   */
  load(
    tx: Prisma.TransactionClient,
    userId: string,
    revs: bigint[],
    userKey: UserKeySource,
  ): Promise<PulledRow[]>;
}

/** A change that passed its schema, ready to apply. */
export interface PreparedChange {
  key: string;
  apply(ctx: ApplyContext): Promise<ApplyOutcome>;
}

/** An applier with its change type hidden, so the service can hold them in one list. */
export interface RegisteredApplier {
  readonly type: string;
  readonly table: string;
  readonly schema: z.ZodType;
  /** Parses a raw change, or says why it doesn't match the schema. */
  prepare(raw: unknown): PreparedChange | { invalid: string };
  load: SyncApplier<ChangeShape>['load'];
}

export function registerApplier<C extends ChangeShape>(
  applier: SyncApplier<C>,
): RegisteredApplier {
  return {
    type: applier.type,
    table: applier.table,
    schema: applier.schema,
    load: (tx, userId, revs, userKey) =>
      applier.load(tx, userId, revs, userKey),
    prepare(raw) {
      // Messages written in the schemas are shown; Zod's own (technical) ones are not.
      const parsed = applier.schema.safeParse(raw, {
        error: () => ERROR.VALIDATION_FAILED.message,
      });
      if (!parsed.success) {
        return {
          invalid:
            parsed.error.issues[0]?.message ?? ERROR.VALIDATION_FAILED.message,
        };
      }
      const change = parsed.data;
      return {
        key: applier.key(change),
        // Every pushed time is checked here, so no applier can forget it.
        apply: (ctx) =>
          hasTimeTooFarAhead(change, ctx.now)
            ? Promise.resolve(reject('CLOCK_AHEAD'))
            : applier.apply(ctx, change),
      };
    },
  };
}

/** A `timestamp` from the database as the ISO string the app stores. */
export const iso = (value: Date): string => value.toISOString();
export const isoOrNull = (value: Date | null): string | null =>
  value ? value.toISOString() : null;
