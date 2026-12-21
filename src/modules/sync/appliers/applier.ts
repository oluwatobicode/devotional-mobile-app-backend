import type { z } from 'zod';
import { ERROR } from '../../../common/constants/messages.config';
import type { UserKey } from '../../../common/crypto/user-key';
import type { LocalDate } from '../../../common/utils/dates';
import type { Prisma } from '../../../generated/prisma/client';
import { hasTimeTooFarAhead } from '../merge';

// one applier per change type; add a type here and in index.ts

// user's data key, loaded at most once per push or pull, only when needed
export type UserKeySource = () => Promise<UserKey>;

// What an applier gets for one pushed change. Everything runs inside the push's transaction.
export interface ApplyContext {
  // The push's transaction, which holds this user's sync lock.
  tx: Prisma.TransactionClient;
  userId: string;
  // The server's time for this push (no pushed time is more than 5 minutes after it).
  now: Date;
  // The user's today in their time zone, for the date window.
  today: LocalDate;
  // The user's data key, for the private types' text (loaded once per push).
  userKey: UserKeySource;
  // first sign-in upload: import date rules, prayer tick needs no session
  importing: boolean;
  // call when board data changes; push clears cached boards after commit
  boardChanged?: () => void;
  // false when the user already stores the most rows of this type (SYNC_ROW_LIMITS)
  reserveRow?: (type: LimitedSyncType) => Promise<boolean>;
}

// per-user row caps on the types whose ids are free (block 6.4, backend.md §3); tombstones count
export const SYNC_ROW_LIMITS = {
  prayerPoint: 3_000,
  prayerSession: 10_000,
} as const;
export type LimitedSyncType = keyof typeof SYNC_ROW_LIMITS;

// Why a single change was refused. Codes and messages come from messages.config.ts.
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
  SYNC_LIMIT_REACHED: ERROR.SYNC_LIMIT_REACHED,
} as const;
export type RejectionCode = keyof typeof REJECTION;

export type ApplyOutcome = { ok: true } | { ok: false; reason: RejectionCode };
export const APPLIED: ApplyOutcome = { ok: true };
export const reject = (reason: RejectionCode): ApplyOutcome => ({
  ok: false,
  reason,
});

// One row as a pull returns it: the same `{ type, op, data }` a push sends, plus `rev`.
export interface PulledChange {
  type: string;
  op: 'upsert' | 'delete';
  data: Record<string, unknown>;
}
export interface PulledRow {
  rev: bigint;
  change: PulledChange;
}

// A change as pushed: `{ type, op, data }`.
export interface ChangeShape {
  type: string;
  op: 'upsert' | 'delete';
  data: object;
}

export interface SyncApplier<C extends ChangeShape> {
  // The change's `type` on the wire.
  readonly type: C['type'];
  // The Postgres table holding these rows (has `userId` and `rev`), for pull.
  readonly table: string;
  // The whole change `{ type, op, data }`. Unknown keys are dropped.
  readonly schema: z.ZodType<C>;
  // A short id for the row, returned with a rejection (`"2026-12-13:prayer"`, `"JHN.3.16"`).
  key(change: C): string;
  // check everything before writing; never write when nothing changes (rev)
  apply(ctx: ApplyContext, change: C): Promise<ApplyOutcome>;
  // rows with these revs as changes; undecryptable rows are left out
  load(
    tx: Prisma.TransactionClient,
    userId: string,
    revs: bigint[],
    userKey: UserKeySource,
  ): Promise<PulledRow[]>;
}

// A change that passed its schema, ready to apply.
export interface PreparedChange {
  key: string;
  apply(ctx: ApplyContext): Promise<ApplyOutcome>;
}

// An applier with its change type hidden, so the service can hold them in one list.
export interface RegisteredApplier {
  readonly type: string;
  readonly table: string;
  readonly schema: z.ZodType;
  // Parses a raw change, or says why it doesn't match the schema.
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

// A `timestamp` from the database as the ISO string the app stores.
export const iso = (value: Date): string => value.toISOString();
export const isoOrNull = (value: Date | null): string | null =>
  value ? value.toISOString() : null;
