import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { Options as PinoHttpOptions } from 'pino-http';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { ERROR } from '../src/common/constants/messages.config';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { localDateFromDb, localToday } from '../src/common/utils/dates';
import { loggerConfig } from '../src/config/logger.config';
import type { Prisma } from '../src/generated/prisma/client';
import { CleanupService, CLEANUP_LOCK_KEY } from '../src/jobs/cleanup.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { doneByDay, streakSummaryInZone } from '../src/modules/sync/streak';
import { SYNC_CLOCK } from '../src/modules/sync/sync.clock';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type {
  PullChange,
  PullResult,
  PushResult,
} from '../src/types/sync.types';

/**
 * Phase 3 adversarial tests: sync push and pull (blocks 3.1–3.5) under races, odd input,
 * clock trouble, tampering and other users, against the real database and Redis.
 *
 * Races are made deterministic by pausing a push at a chosen point (a one-shot wrapper
 * around the transaction client its appliers get, see `pausePush`) and running the other
 * actor (cleanup, another push) to completion inside the pause, never by timing.
 *
 * The bugs this file found (marked `itBug` at first) are fixed; their tests are plain `it` now,
 * each with a note on the fix above it.
 *
 * Every log line (pino, every level) is captured; the last test checks that no private text
 * pushed anywhere in this file reached one, including from requests that failed.
 */

jest.setTimeout(120_000);

// ── Logs: everything this app logs, captured ──────────────────────────────────
const logLines: string[] = [];
const capture = new Writable({
  write(chunk: Buffer, _encoding, done) {
    logLines.push(chunk.toString('utf8'));
    done();
  },
});
loggerConfig.pinoHttp = [
  {
    ...(loggerConfig.pinoHttp as PinoHttpOptions),
    level: 'trace',
    transport: undefined,
  },
  capture,
];

const DOMAIN = '@p3-adv.test';
const RUN = `p3adv-${Date.now()}`;
const NOW = new Date('2026-12-13T10:00:00.000Z'); // 11:00 in Lagos
const DAY = 24 * 3600 * 1000;
const SERMON_ID = `${RUN}-s1`;
const SERMON_2 = `${RUN}-s2`;
const PLAN_ID = 'gospels-30';

/** Every distinctive private text this file pushes; none may reach a log or a raw row. */
const SECRETS: string[] = [];
const secret = (text: string) => {
  SECRETS.push(text);
  return text;
};

type Change = { type: string; op: string; data: Record<string, unknown> };
type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
/** An ISO time `minutes` from the pinned NOW. */
const T = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000).toISOString();
let ids = 0;
const newId = (what: string) => `${RUN}-${what}-${++ids}`.slice(0, 64);

const up = (type: string, data: Record<string, unknown>): Change => ({
  type,
  op: 'upsert',
  data,
});
const del = (type: string, data: Record<string, unknown>): Change => ({
  type,
  op: 'delete',
  data,
});
const verse = (book: string, chapter: number, v: number) => ({
  book,
  chapter,
  verse: v,
});

/**
 * A wrapper around a Prisma transaction client that runs `hook` around one model method
 * (once). Used to pause a push between an applier's read and its write.
 */
function interceptTx(
  tx: Prisma.TransactionClient,
  model: string,
  method: string,
  hook: (call: () => Promise<unknown>) => Promise<unknown>,
): Prisma.TransactionClient {
  let used = false;
  return new Proxy(tx, {
    get(target, prop): unknown {
      const value: unknown = Reflect.get(target, prop, target);
      if (prop === model && value && typeof value === 'object') {
        return new Proxy(value, {
          get(m, q): unknown {
            const fn: unknown = Reflect.get(m, q, m);
            if (typeof fn !== 'function') return fn;
            const bound = (...args: unknown[]): Promise<unknown> =>
              Reflect.apply(fn, m, args) as Promise<unknown>;
            if (q !== method) return bound;
            return (...args: unknown[]) => {
              if (used) return bound(...args);
              used = true;
              return hook(() => bound(...args));
            };
          },
        });
      }
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

describe('Phase 3 adversarial (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let crypto: CryptoService;
  let cleanup: CleanupService;
  let now = NOW;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const push = (token: string, changes: unknown, header?: string) => {
    const req = http()
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${token}`);
    if (header !== undefined) req.set('X-Sync-Import', header);
    return req.send({ changes });
  };
  const pushOk = async (token: string, changes: unknown, header?: string) => {
    const res = await push(token, changes, header);
    expect({ status: res.status, body: res.status === 200 ? 'ok' : (res.body as unknown) }).toEqual({ status: 200, body: 'ok' }); // prettier-ignore
    return dataOf<PushResult>(res);
  };
  const importOk = (token: string, changes: unknown) =>
    pushOk(token, changes, 'initial');
  const pull = (token: string, query: Record<string, string | number>) =>
    http()
      .get('/v1/sync/pull')
      .query(query)
      .set('Authorization', `Bearer ${token}`);
  const pullPage = async (token: string, since = '0', limit?: number) =>
    dataOf<PullResult>(
      await pull(token, limit ? { since, limit } : { since }).expect(200),
    );
  async function pullAll(token: string, since = '0', limit?: number) {
    const changes: PullChange[] = [];
    let cursor = since;
    for (;;) {
      const page = await pullPage(token, cursor, limit);
      changes.push(...page.changes);
      cursor = page.rev;
      if (!page.hasMore) return { changes, rev: cursor };
    }
  }
  const ofType = (changes: PullChange[], type: string) =>
    changes.filter((c) => c.type === type);
  /** The last pulled version of each row (what a phone ends up with). */
  function fold(changes: PullChange[]): Map<string, PullChange> {
    const out = new Map<string, PullChange>();
    for (const c of changes) out.set(rowKey(c), c);
    return out;
  }
  function rowKey({ type, data: d }: { type: string; data: Record<string, unknown> }): string {
    const k = (...f: string[]) => f.map((x) => String(d[x])).join('.');
    switch (type) {
      case 'dayTrack': return `${type}:${k('localDate', 'track')}`;
      case 'graceDay': return `${type}:${k('localDate')}`;
      case 'milestone': return `${type}:${k('days')}`;
      case 'chapterRead': return `${type}:${k('book', 'chapter')}`;
      case 'highlight': case 'bookmark': return `${type}:${k('book', 'chapter', 'verse')}`;
      case 'sermonProgress': case 'sermonNote': return `${type}:${k('sermonId')}`;
      case 'planProgress': return `${type}:${k('planId')}`;
      case 'inboxItem': case 'prayerSession': case 'prayerPoint': return `${type}:${k('id')}`;
      default: return type;
    }
  } // prettier-ignore
  const stripRev = (m: Map<string, PullChange>) =>
    new Map(
      [...m].map(([k, c]) => [k, { type: c.type, op: c.op, data: c.data }]),
    );
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });
  /** The highest rev of any of this user's synced rows, straight from the database. */
  const maxRev = async (userId: string) => {
    const tables = [
      'Preferences', 'DayTrack', 'GraceDay', 'MilestoneSeen', 'ChapterRead', 'BiblePosition',
      'Highlight', 'Bookmark', 'SermonProgress', 'PlanProgress', 'InboxItem', 'PrayerPoint',
      'PrayerSession', 'SermonNote',
    ]; // prettier-ignore
    const [row] = await prisma.$queryRawUnsafe<{ rev: string | null }[]>(
      `SELECT GREATEST(${tables.map((t) => `(SELECT max(rev) FROM "${t}" WHERE "userId" = $1)`).join(', ')})::text AS rev`,
      userId,
    );
    return row?.rev ?? '0';
  };

  async function newUser(timezone?: string) {
    const user = await prisma.user.create({
      data: {
        ...newUserData(crypto, {
          email: `u-${++counter}-${Date.now()}${DOMAIN}`,
          name: 'Phase Three',
          passwordHash: null,
        }),
        // Signed up "now" by the sync clock (the 30-day import window counts from here).
        createdAt: now,
        ...(timezone ? { timezone } : {}),
      },
    });
    const auth = app.get(AuthService);
    const a = await auth.startSession(user, {});
    const b = await auth.startSession(user, {});
    return { userId: user.id, phoneA: a.accessToken, phoneB: b.accessToken };
  }

  /**
   * Runs the next push with its transaction client wrapped by `wrap` (one-shot): the hook
   * fires inside the push, while it holds the user's lock and its transaction is open.
   */
  function pausePush(
    wrap: (tx: Prisma.TransactionClient) => Prisma.TransactionClient,
  ) {
    type Fn = (tx: Prisma.TransactionClient) => Promise<unknown>;
    type Options = { maxWait?: number; timeout?: number };
    const real = prisma.withUserSyncLock.bind(prisma) as (
      userId: string,
      fn: Fn,
      options?: Options,
    ) => Promise<unknown>;
    jest
      .spyOn(prisma, 'withUserSyncLock')
      .mockImplementationOnce((userId: string, fn: Fn, options?: Options) =>
        real(userId, (tx) => fn(wrap(tx)), options),
      );
  }

  /** Every stored value of the user's rows in every table that holds user data, as bytes. */
  async function rawValues(userId: string): Promise<Buffer[]> {
    const tables = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = 'userId'`,
    );
    const queries = tables.map(
      ({ table_name }) => [table_name, `"userId" = $1`] as [string, string],
    );
    // PrayerPointVerse and PrayerSessionPoint carry userId too (ids are per user).
    const out: Buffer[] = [];
    for (const [table, where] of queries) {
      const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
        `SELECT * FROM "${table}" WHERE ${where}`,
        userId,
      );
      for (const row of rows) {
        for (const v of Object.values(row)) {
          out.push(
            v instanceof Uint8Array
              ? Buffer.from(v)
              : Buffer.from(
                  JSON.stringify(v, (_k, x: unknown) =>
                    typeof x === 'bigint' ? x.toString() : x,
                  ) ?? '',
                ),
          );
        }
      }
    }
    return out;
  }
  const expectNotStored = async (userId: string, pieces: string[]) => {
    const values = await rawValues(userId);
    expect(values.length).toBeGreaterThan(0);
    for (const piece of pieces) {
      const bytes = Buffer.from(piece, 'utf8');
      const json = Buffer.from(JSON.stringify(piece).slice(1, -1), 'utf8');
      const hits = values.filter((v) => v.includes(bytes) || v.includes(json));
      expect({ piece, hits: hits.length }).toEqual({ piece, hits: 0 });
    }
  };

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SYNC_CLOCK)
      .useValue(() => now)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    crypto = app.get(CryptoService);
    cleanup = new CleanupService(prisma, redis);
    await cleanUsers();
    await redis.client.del(CLEANUP_LOCK_KEY);

    await seedReadingPlans(
      prisma,
      JSON.parse(
        readFileSync(
          join(__dirname, '../prisma/data/reading-plans.json'),
          'utf8',
        ),
      ),
    );
    for (const id of [SERMON_ID, SERMON_2]) {
      await prisma.sermon.create({
        data: { id, rawTitle: 'Faith', title: 'Faith', durationSec: 3600, publishedAt: NOW },
      }); // prettier-ignore
    }
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (prisma) {
      await cleanUsers();
      await prisma.sermon.deleteMany({ where: { id: { in: [SERMON_ID, SERMON_2] } } });
    } // prettier-ignore
    await redis?.client.flushdb();
    await app?.close();
  });

  afterEach(() => {
    now = NOW;
    jest.restoreAllMocks();
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('data integrity under concurrency', () => {
    it('paging a pull while two phones push: no row skipped or repeated, hasMore right, since past the end', async () => {
      const { phoneA, phoneB } = await newUser();
      const other = await newUser();
      // 40 rows to start with.
      await pushOk(phoneA, Array.from({ length: 40 }, (_, i) =>
        up('highlight', { ...verse('GEN', 1 + i, 1), color: 'tint-green', at: T(-100) }),
      )); // prettier-ignore

      const pages: PullResult[] = [];
      let cursor = '0';
      const pager = (async () => {
        for (let i = 0; i < 30; i++) {
          const page = await pullPage(phoneA, cursor, 5);
          pages.push(page);
          cursor = page.rev;
          if (!page.hasMore) break;
        }
      })();
      const pushes = Array.from({ length: 8 }, (_, n) =>
        pushOk(n % 2 ? phoneA : phoneB, [
          // New rows and edits of rows the pager may already have passed.
          up('highlight', { ...verse('EXO', 1 + n, 1), color: 'tint-bible', at: T(-50 + n) }),
          up('highlight', { ...verse('GEN', 1 + n * 4, 1), color: 'tint-sermon', at: T(-50 + n) }),
          up('chapterRead', { book: 'JHN', chapter: 1 + n }),
        ]),
      ); // prettier-ignore
      // Another user's pushes interleave in the rev sequence.
      const others = Array.from({ length: 4 }, (_, n) =>
        pushOk(other.phoneA, [
          up('chapterRead', { book: 'MRK', chapter: 1 + n }),
        ]),
      );
      await Promise.all([pager, ...pushes, ...others]);
      // Finish paging once the pushes are done.
      for (;;) {
        const page = await pullPage(phoneA, cursor, 5);
        pages.push(page);
        cursor = page.rev;
        if (!page.hasMore) break;
      }

      const seen = pages.flatMap((p) => p.changes);
      const revs = seen.map((c) => BigInt(c.rev));
      for (let i = 1; i < revs.length; i++)
        expect(revs[i] > revs[i - 1]).toBe(true);
      for (const p of pages) {
        expect(p.changes.length).toBeLessThanOrEqual(5);
        if (p.changes.length) expect(p.rev).toBe(p.changes.at(-1)!.rev);
        if (p.hasMore) expect(p.changes).toHaveLength(5);
      }
      expect(seen.some((c) => c.data.book === 'MRK')).toBe(false);
      // Same end state as a fresh phone.
      const fresh = await pullAll(phoneB);
      expect(stripRev(fold(seen))).toEqual(stripRev(fold(fresh.changes)));
      expect(cursor).toBe(fresh.rev);
      // Past the end: nothing, cursor echoed.
      expect(await pullPage(phoneA, cursor)).toEqual({
        changes: [],
        rev: cursor,
        hasMore: false,
      });
      expect(await pullPage(phoneA, '999999999999999')).toEqual({
        changes: [], rev: '999999999999999', hasMore: false,
      }); // prettier-ignore
    });

    it('a page of exactly `limit` rows says hasMore: false', async () => {
      const { phoneA } = await newUser();
      await pushOk(phoneA, [
        up('milestone', { days: 7 }),
        up('milestone', { days: 30 }),
      ]);
      // preferences + 2 milestones + their 2 badge inbox items (made by the server, 4.3) = 5 rows.
      const page = await pullPage(phoneA, '0', 5);
      expect(page.changes).toHaveLength(5);
      expect(page.changes.filter((c) => c.type === 'inboxItem')).toHaveLength(
        2,
      );
      expect(page.hasMore).toBe(false);
      const short = await pullPage(phoneA, '0', 4);
      expect(short.hasMore).toBe(true);
    });

    // Fixed (was a 500 losing the whole push): the cleanup job hard-deletes a 90-day-old
    // tombstone after an applier has read it and before it writes. The applier's write finds
    // no row (Prisma P2025); `inSavepoint` now rolls back that change alone and applies it once
    // more, which finds no row and creates it.
    it('cleanup purging a tombstone between an applier’s read and its write: that change is re-applied, the rest kept', async () => {
      const { userId, phoneA } = await newUser();
      const old = new Date(NOW.getTime() - 100 * DAY);
      await prisma.highlight.create({
        data: {
          id: randomUUID(), userId, ...verse('JHN', 3, 16), color: 'TINT_GREEN',
          createdAt: old, updatedAt: old, deletedAt: old, tombstonedAt: old,
        },
      }); // prettier-ignore
      let cleaned: unknown;
      pausePush((tx) =>
        interceptTx(tx, 'highlight', 'findUnique', async (call) => {
          const found = await call();
          cleaned = await cleanup.run(NOW);
          return found;
        }),
      );
      const res = await push(phoneA, [
        up('milestone', { days: 7 }),
        up('highlight', {
          ...verse('JHN', 3, 16),
          color: 'tint-bible',
          at: T(0),
        }),
      ]);
      expect(cleaned).toHaveProperty('tombstones');
      expect(res.status).toBe(200);
      expect(dataOf<PushResult>(res)).toMatchObject({
        applied: 2,
        rejected: [],
      });
      expect(await prisma.milestoneSeen.count({ where: { userId } })).toBe(1);
      const row = await prisma.highlight.findFirstOrThrow({
        where: { userId },
      });
      expect(row).toMatchObject({ color: 'TINT_BIBLE', deletedAt: null, tombstonedAt: null }); // prettier-ignore
    });

    it('the same race on a prayer point (verses and all): re-applied as a new point, nothing lost', async () => {
      const { userId, phoneA } = await newUser();
      const old = new Date(NOW.getTime() - 100 * DAY);
      const id = newId('pp');
      await pushOk(phoneA, [
        del('prayerPoint', { id, updatedAt: old.toISOString() }),
      ]);
      // Stored 100 days ago (the server's time), so this run purges it.
      await prisma.prayerPoint.updateMany({ where: { userId, id }, data: { tombstonedAt: old } }); // prettier-ignore
      pausePush((tx) =>
        interceptTx(tx, 'prayerPoint', 'findUnique', async (call) => {
          const found = await call();
          await cleanup.run(NOW);
          return found;
        }),
      );
      const changes = [
        up('milestone', { days: 30 }),
        up('prayerPoint', {
          id,
          text: secret('P3 race text about my landlord'),
          updatedAt: T(0),
        }),
      ];
      const res = await pushOk(phoneA, changes);
      expect(res).toMatchObject({ applied: 2, rejected: [] });
      expect(await prisma.milestoneSeen.count({ where: { userId } })).toBe(1);
      const state = fold((await pullAll(phoneA)).changes);
      expect(state.get(`prayerPoint:${id}`)).toMatchObject({ op: 'upsert', data: { text: 'P3 race text about my landlord' } }); // prettier-ignore
      // A retry changes nothing.
      expect((await pushOk(phoneA, changes)).rev).toBe(res.rev);
    });

    it('cleanup during a push that is reviving the same tombstone neither blocks nor deletes it', async () => {
      const { userId, phoneA } = await newUser();
      const old = new Date(NOW.getTime() - 100 * DAY);
      await prisma.bookmark.create({
        data: { id: randomUUID(), userId, ...verse('ROM', 8, 28), createdAt: old, deletedAt: old, tombstonedAt: old },
      }); // prettier-ignore
      let result: unknown;
      pausePush((tx) =>
        interceptTx(tx, 'bookmark', 'update', async (call) => {
          const updated = await call(); // the row is now locked by this push
          result = await cleanup.run(NOW); // SKIP LOCKED: must return, not wait
          return updated;
        }),
      );
      await pushOk(phoneA, [
        up('bookmark', { ...verse('ROM', 8, 28), at: T(0) }),
      ]);
      expect(result).toHaveProperty('tombstones');
      const row = await prisma.bookmark.findFirstOrThrow({ where: { userId } });
      expect(row.deletedAt).toBeNull();
    });

    it('500 heavy prayer points (2,000 characters, 20 verses each) in one push, twice at once from two phones', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const refs = [
        'Psalm 23:1',
        'Isaiah 26:3',
        'Philippians 4:6–7',
        'James 1:5',
        'John 3:16',
      ];
      const batch = (who: string) =>
        Array.from({ length: 500 }, (_, i) =>
          up('prayerPoint', {
            id: `${RUN}-heavy-${who}-${i}`,
            text: `Lord heal and provide ${i} `.padEnd(2000, 'amen '),
            verses: Array.from({ length: 20 }, (_, v) => ({ ref: refs[v % 5], suggested: v % 2 === 0 })),
            updatedAt: T(-10),
          }),
        ); // prettier-ignore
      const a = batch('a');
      expect(JSON.stringify({ changes: a }).length).toBeLessThan(
        2 * 1024 * 1024,
      );
      const started = Date.now();
      const [ra, rb] = await Promise.all([
        pushOk(phoneA, a),
        pushOk(phoneB, batch('b')),
      ]);
      const took = Date.now() - started;
      expect(ra.applied + rb.applied).toBe(1000);
      expect(await prisma.prayerPoint.count({ where: { userId } })).toBe(1000);
      expect(
        await prisma.prayerPointVerse.count({ where: { point: { userId } } }),
      ).toBe(20_000);
      // Both together well inside the 60 s transaction the second one shares with its wait.
      expect(took).toBeLessThan(45_000);
      // The retry writes nothing.
      const again = await pushOk(phoneA, a);
      expect(again.rev).toBe(await maxRev(userId));
      // Revs are decimal strings: compare them as numbers ("699" > "1199" as text).
      expect(again.rev).toBe(BigInt(rb.rev) > BigInt(ra.rev) ? rb.rev : ra.rev);
    }, 240_000);

    it('an import and a normal push at the same time: serialized, each with its own date rules', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const [imp, normal] = await Promise.all([
        importOk(phoneA, [
          up('dayTrack', { localDate: '2026-06-01', track: 'bible' }),
          up('dayTrack', { localDate: '2026-06-01', track: 'prayer' }),
        ]),
        pushOk(phoneB, [
          up('dayTrack', { localDate: '2026-06-02', track: 'bible' }),
          up('dayTrack', { localDate: '2026-12-13', track: 'bible' }),
        ]),
      ]);
      expect(imp.rejected).toEqual([]);
      expect(normal.rejected.map((r) => [r.index, r.reason])).toEqual([
        [0, 'DATE_TOO_OLD'],
      ]);
      const days = await prisma.dayTrack.findMany({ where: { userId } });
      expect(days.map((d) => `${localDateFromDb(d.localDate)}:${d.track}`).sort()).toEqual([
        '2026-06-01:BIBLE', '2026-06-01:PRAYER', '2026-12-13:BIBLE',
      ]); // prettier-ignore
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('idempotency: retrying a push never moves rev, for every type', () => {
    /** One change per type and op, with every optional field (`full`) or none (`bare`). */
    async function everyType(userId: string) {
      const inboxId = newId('inbox');
      await prisma.inboxItem.create({
        data: {
          id: inboxId,
          userId,
          title: 'Hi',
          body: 'Welcome',
          href: '/inbox',
        },
      });
      const pointId = newId('pp');
      const goneId = newId('pp');
      const sesDone = newId('ses');
      const sesOpen = newId('ses');
      const full: Change[] = [
        up('preferences', { tracks: ['bible', 'prayer', 'sermons'], theme: 'dark', wearing: ['crown'], notifications: { church: true }, updatedAt: T(-30) }),
        up('dayTrack', { id: newId('dt'), localDate: '2026-12-13', track: 'bible', doneAt: T(-20) }),
        up('graceDay', { id: newId('gd'), localDate: '2026-12-11' }),
        up('milestone', { days: 7, seenAt: T(-20) }),
        up('chapterRead', { book: 'JHN', chapter: 3, firstReadAt: T(-60), lastReadAt: T(-20) }),
        up('biblePosition', { book: 'JHN', chapter: 3, updatedAt: T(-20) }),
        up('highlight', { ...verse('JHN', 3, 16), color: 'tint-green', at: T(-20) }),
        del('highlight', { ...verse('JHN', 3, 17), at: T(-20) }),
        up('bookmark', { ...verse('PSA', 23, 1), at: T(-20) }),
        del('bookmark', { ...verse('PSA', 23, 2), at: T(-20) }),
        up('sermonProgress', { sermonId: SERMON_ID, watchedAt: T(-25), positionSec: 600, updatedAt: T(-20) }),
        up('planProgress', { planId: PLAN_ID, startedAt: T(-600), done: [3, 1, 2, 2], active: true, updatedAt: T(-20) }),
        up('inboxItem', { id: inboxId, readAt: T(-20), dismissedAt: T(-10) }),
        up('prayerPoint', { id: pointId, text: 'Wisdom for my new job', verses: [{ ref: 'James 1:5', suggested: true }], createdAt: T(-90), answeredAt: T(-15), testimony: 'Got it', updatedAt: T(-15) }),
        del('prayerPoint', { id: goneId, updatedAt: T(-15) }),
        up('prayerSession', { id: sesDone, date: '2026-12-13', minutes: 10, points: 1, note: 'Be still', pointIds: [pointId], startedAt: T(-30), finishedAt: T(-20) }),
        up('prayerSession', { id: sesOpen, date: '2026-12-13', minutes: 3, points: 0, note: '', pointIds: [], startedAt: T(-5), finishedAt: null }),
        up('sermonNote', { sermonId: SERMON_ID, stoodOut: 'Faith', verses: ['Hebrews 11:1'], action: 'Trust', updatedAt: T(-20) }),
        del('sermonNote', { sermonId: SERMON_2, updatedAt: T(-20) }),
        // Prayer tick after the session that made it (the app's order).
        up('dayTrack', { localDate: '2026-12-13', track: 'prayer', doneAt: T(-20) }),
      ]; // prettier-ignore
      // The same changes without any optional field (same row keys and versions).
      const bare: Change[] = full.map((c) => {
        const d = { ...c.data };
        for (const k of ['id', 'doneAt', 'seenAt', 'firstReadAt', 'lastReadAt', 'watchedAt', 'positionSec', 'createdAt', 'answeredAt', 'testimony', 'note', 'pointIds', 'startedAt', 'stoodOut', 'verses', 'action', 'active', 'dismissedAt', 'tracks', 'wearing', 'notifications']) {
          if (k === 'id' && ['inboxItem', 'prayerPoint', 'prayerSession'].includes(c.type)) continue;
          if (k === 'startedAt' && c.type === 'planProgress') continue;
          delete d[k];
        }
        if (c.type === 'prayerPoint' && c.op === 'upsert') d.verses = [{ ref: 'James 1:5', suggested: true }];
        return { ...c, data: d };
      }); // prettier-ignore
      return { full, bare };
    }

    for (const variant of ['full', 'bare'] as const) {
      it(`${variant}: the same batch again (an hour later, and from both phones at once) changes nothing`, async () => {
        const { userId, phoneA, phoneB } = await newUser();
        const batches = await everyType(userId);
        const batch = batches[variant];
        const first = await pushOk(phoneA, batch);
        expect(first.rejected).toEqual([]);
        expect(first.applied).toBe(batch.length);
        expect(first.rev).toBe(await maxRev(userId));
        const rows = await rawValues(userId);

        now = new Date(NOW.getTime() + 60 * 60_000);
        const second = await pushOk(phoneA, batch);
        const [third, fourth] = await Promise.all([pushOk(phoneA, batch), pushOk(phoneB, batch)]);
        for (const r of [second, third, fourth]) {
          expect(r).toMatchObject({ applied: batch.length, rejected: [], rev: first.rev });
        }
        expect(await pullPage(phoneB, first.rev)).toEqual({ changes: [], rev: first.rev, hasMore: false });
        // Same rows, byte for byte (ciphertexts included: nothing was re-encrypted).
        expect((await rawValues(userId)).map((b) => b.toString('hex')).sort()).toEqual(
          rows.map((b) => b.toString('hex')).sort(),
        );
      }); // prettier-ignore
    }

    it('full, then the bare copy (a phone that lost its optional fields), changes nothing', async () => {
      const { userId, phoneA } = await newUser();
      const { full, bare } = await everyType(userId);
      const first = await pushOk(phoneA, full);
      now = new Date(NOW.getTime() + 30 * 60_000);
      const again = await pushOk(phoneA, bare);
      expect(again.rejected).toEqual([]);
      expect(again.rev).toBe(first.rev);
    });

    // Fixed: a time more than 5 minutes ahead used to be clamped to the server's now *of that
    // push*, so every retry got a later time, rewrote the row and moved rev. Such a change is now
    // refused (CLOCK_AHEAD) every time, so a retry is refused the same way and writes nothing.
    it('a retried change with a far-future time does not move rev', async () => {
      const { phoneA } = await newUser();
      const future = new Date(NOW.getTime() + 365 * DAY).toISOString();
      const batch = [
        up('highlight', {
          ...verse('JHN', 1, 1),
          color: 'tint-green',
          at: future,
        }),
        up('biblePosition', { book: 'JHN', chapter: 1, updatedAt: future }),
      ];
      const first = await pushOk(phoneA, batch);
      expect(first.rejected.map((r) => r.reason)).toEqual([
        'CLOCK_AHEAD',
        'CLOCK_AHEAD',
      ]);
      now = new Date(NOW.getTime() + 10 * 60_000);
      const retry = await pushOk(phoneA, batch);
      expect(retry.rev).toBe(first.rev);
      expect(retry.rejected).toEqual(first.rejected);
    });

    // Fixed (same root): phone A's clock is a year ahead. Its edit used to be clamped to the
    // push's now, and its retry, clamped again to a later now, overwrote phone B's newer edit.
    // Now A's edit is refused every time, so B's real edit stands.
    it('a retried far-future edit does not overwrite a later real edit from another phone', async () => {
      const { phoneA, phoneB } = await newUser();
      const future = new Date(NOW.getTime() + 365 * DAY).toISOString();
      const aEdit = [
        up('highlight', {
          ...verse('JHN', 1, 2),
          color: 'tint-green',
          at: future,
        }),
      ];
      await pushOk(phoneA, aEdit);
      now = new Date(NOW.getTime() + 2 * 60_000);
      await pushOk(phoneB, [
        up('highlight', {
          ...verse('JHN', 1, 2),
          color: 'tint-bible',
          at: T(2),
        }),
      ]);
      now = new Date(NOW.getTime() + 4 * 60_000);
      await pushOk(phoneA, aEdit);
      const state = fold((await pullAll(phoneB)).changes);
      expect(state.get('highlight:JHN.1.2')?.data.color).toBe('tint-bible');
    });

    it('a far-future edit is refused (nothing stored); 5 minutes ahead is fine; a real edit still applies', async () => {
      const { phoneA, phoneB } = await newUser();
      const future = new Date(NOW.getTime() + 365 * DAY).toISOString();
      const r = await pushOk(phoneA, [
        up('planProgress', { planId: PLAN_ID, startedAt: T(-60), done: [1], updatedAt: future }),
        up('chapterRead', { book: 'JHN', chapter: 2, lastReadAt: T(6) }),
        up('chapterRead', { book: 'JHN', chapter: 3, lastReadAt: T(5) }),
      ]);
      expect(r.rejected.map((x) => [x.index, x.reason])).toEqual([[0, 'CLOCK_AHEAD'], [1, 'CLOCK_AHEAD']]);
      expect(r.rejected[0].message).toBe(ERROR.CLOCK_AHEAD.message);
      let state = fold((await pullAll(phoneB)).changes);
      expect(state.get(`planProgress:${PLAN_ID}`)).toBeUndefined();
      expect(state.get('chapterRead:JHN.3')).toBeDefined();
      now = new Date(NOW.getTime() + 60_000);
      await pushOk(phoneB, [up('planProgress', { planId: PLAN_ID, startedAt: T(-60), done: [1, 2], updatedAt: T(1) })]);
      state = fold((await pullAll(phoneA)).changes);
      expect(state.get(`planProgress:${PLAN_ID}`)?.data.done).toEqual([1, 2]);
    }); // prettier-ignore
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('merge edges', () => {
    it('equal updatedAt: the first stored version stays; a delete at the same moment wins', async () => {
      const { phoneA, phoneB } = await newUser();
      const id = newId('pp');
      await pushOk(phoneA, [
        up('prayerPoint', { id, text: 'First', updatedAt: T(-5) }),
        up('highlight', {
          ...verse('GEN', 1, 1),
          color: 'tint-green',
          at: T(-5),
        }),
        up('biblePosition', { book: 'GEN', chapter: 1, updatedAt: T(-5) }),
        up('preferences', { theme: 'dark', updatedAt: T(-5) }),
        up('sermonNote', {
          sermonId: SERMON_ID,
          stoodOut: 'First',
          updatedAt: T(-5),
        }),
      ]);
      const before = await pullAll(phoneA);
      const tie = await pushOk(phoneB, [
        up('prayerPoint', { id, text: 'Second', updatedAt: T(-5) }),
        up('highlight', {
          ...verse('GEN', 1, 1),
          color: 'tint-bible',
          at: T(-5),
        }),
        up('biblePosition', { book: 'EXO', chapter: 2, updatedAt: T(-5) }),
        up('preferences', { theme: 'light', updatedAt: T(-5) }),
        up('sermonNote', {
          sermonId: SERMON_ID,
          stoodOut: 'Second',
          updatedAt: T(-5),
        }),
      ]);
      expect(tie.rev).toBe(before.rev);
      const deletes = await pushOk(phoneB, [
        del('prayerPoint', { id, updatedAt: T(-5) }),
        del('highlight', { ...verse('GEN', 1, 1), at: T(-5) }),
        del('sermonNote', { sermonId: SERMON_ID, updatedAt: T(-5) }),
      ]);
      expect(deletes.rejected).toEqual([]);
      const state = fold((await pullAll(phoneA)).changes);
      expect(state.get(`prayerPoint:${id}`)?.op).toBe('delete');
      expect(state.get('highlight:GEN.1.1')?.op).toBe('delete');
      expect(state.get(`sermonNote:${SERMON_ID}`)?.op).toBe('delete');
      expect(state.get('biblePosition')?.data.book).toBe('GEN');
      expect(state.get('preferences')?.data.theme).toBe('dark');
    });

    it('delete then re-create with a newer time brings every deletable type back', async () => {
      const { phoneA, phoneB } = await newUser();
      const id = newId('pp');
      await pushOk(phoneA, [
        up('prayerPoint', { id, text: 'Old', updatedAt: T(-30) }),
        del('prayerPoint', { id, updatedAt: T(-20) }),
        up('prayerPoint', { id, text: 'Back again', verses: [{ ref: 'Psalm 23:1', suggested: false }], updatedAt: T(-10) }),
        del('highlight', { ...verse('JHN', 1, 1), at: T(-20) }),
        up('highlight', { ...verse('JHN', 1, 1), color: 'tint-sermon', at: T(-10) }),
        del('bookmark', { ...verse('JHN', 1, 1), at: T(-20) }),
        up('bookmark', { ...verse('JHN', 1, 1), at: T(-10) }),
        del('sermonNote', { sermonId: SERMON_ID, updatedAt: T(-20) }),
        up('sermonNote', { sermonId: SERMON_ID, action: 'Call mum', updatedAt: T(-10) }),
      ]); // prettier-ignore
      const state = fold((await pullAll(phoneB)).changes);
      expect(state.get(`prayerPoint:${id}`)).toMatchObject({ op: 'upsert', data: { text: 'Back again', verses: [{ ref: 'Psalm 23:1', suggested: false }] } });
      expect(state.get('highlight:JHN.1.1')).toMatchObject({ op: 'upsert', data: { color: 'tint-sermon' } });
      expect(state.get('bookmark:JHN.1.1')).toMatchObject({ op: 'upsert', data: { at: T(-10) } });
      expect(state.get(`sermonNote:${SERMON_ID}`)).toMatchObject({ op: 'upsert', data: { action: 'Call mum' } });
    }); // prettier-ignore

    it('a delete for a row the server never saw, then an older upsert: stays deleted', async () => {
      const { phoneA, phoneB } = await newUser();
      const id = newId('pp');
      await pushOk(phoneA, [
        del('prayerPoint', { id, updatedAt: T(-5) }),
        del('highlight', { ...verse('ACT', 2, 4), at: T(-5) }),
        del('bookmark', { ...verse('ACT', 2, 4), at: T(-5) }),
        del('sermonNote', { sermonId: SERMON_ID, updatedAt: T(-5) }),
      ]);
      const r = await pushOk(phoneB, [
        up('prayerPoint', {
          id,
          text: secret('P3 resurrect me please'),
          updatedAt: T(-6),
        }),
        up('highlight', {
          ...verse('ACT', 2, 4),
          color: 'tint-green',
          at: T(-6),
        }),
        up('bookmark', { ...verse('ACT', 2, 4), at: T(-6) }),
        up('sermonNote', {
          sermonId: SERMON_ID,
          stoodOut: 'old',
          updatedAt: T(-6),
        }),
      ]);
      expect(r.applied).toBe(4);
      const state = fold((await pullAll(phoneB)).changes);
      for (const k of [`prayerPoint:${id}`, 'highlight:ACT.2.4', 'bookmark:ACT.2.4', `sermonNote:${SERMON_ID}`]) {
        expect({ k, op: state.get(k)?.op }).toEqual({ k, op: 'delete' });
      } // prettier-ignore
    });

    it('a session finished, then sent again unfinished: stays finished, its tick stays', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const id = newId('ses');
      const finished = up('prayerSession', { id, date: '2026-12-13', minutes: 12, points: 1, note: 'Amen', finishedAt: T(-5) }); // prettier-ignore
      await pushOk(phoneA, [finished]);
      const r = await pushOk(phoneB, [
        up('prayerSession', { id, date: '2026-12-12', minutes: 1, points: 0, note: 'unfinished copy', finishedAt: null }),
      ]); // prettier-ignore
      expect(r.rejected).toEqual([]);
      const row = await prisma.prayerSession.findFirstOrThrow({
        where: { id },
      });
      expect(row).toMatchObject({ minutes: 12, finishedAt: new Date(T(-5)) });
      expect(localDateFromDb(row.localDate)).toBe('2026-12-13');
      expect(
        await prisma.dayTrack.count({ where: { userId, track: 'PRAYER' } }),
      ).toBe(1);
      expect(r.streak.todayFull).toBe(false); // bible isn't done
    });

    it('preferences: a newer partial edit keeps the other fields; an older one is dropped whole', async () => {
      const { phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [up('preferences', { tracks: ['bible'], quietTime: 'evening', updatedAt: T(-30) })]);
      await pushOk(phoneB, [up('preferences', { theme: 'dark', notifications: { dailyReminder: false }, updatedAt: T(-10) })]);
      // An offline phone changed the plan before that, about a field nobody else touched.
      await pushOk(phoneA, [up('preferences', { tracks: ['bible', 'prayer', 'sermons'], updatedAt: T(-20) })]);
      const prefs = fold((await pullAll(phoneA)).changes).get('preferences')!.data;
      expect(prefs).toMatchObject({
        tracks: ['bible'], // the older plan change is lost (whole-row latest-edit-wins)
        quietTime: 'evening',
        theme: 'dark',
        notifications: { dailyReminder: false, streakAlerts: true, circleActivity: false },
        updatedAt: T(-10),
      });
    }); // prettier-ignore

    it('sermonProgress: an older update still moves watchedAt earlier but not the position', async () => {
      const { phoneA } = await newUser();
      await pushOk(phoneA, [up('sermonProgress', { sermonId: SERMON_ID, positionSec: 900, updatedAt: T(-5) })]);
      await pushOk(phoneA, [up('sermonProgress', { sermonId: SERMON_ID, positionSec: 30, watchedAt: T(-50), updatedAt: T(-40) })]);
      const row = fold((await pullAll(phoneA)).changes).get(`sermonProgress:${SERMON_ID}`)!.data;
      expect(row).toMatchObject({ positionSec: 900, watchedAt: T(-50), updatedAt: T(-5) });
    }); // prettier-ignore
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('isolation between users', () => {
    it('user B can’t change anything of user A’s through any type; the same point and session ids are B’s own rows', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const inboxId = newId('inbox');
      await prisma.inboxItem.create({
        data: {
          id: inboxId,
          userId: alice.userId,
          title: 'A',
          body: 'A',
          href: '/',
        },
      });
      const pointId = newId('pp');
      const sesId = newId('ses');
      const dtId = newId('dt');
      const gdId = newId('gd');
      await pushOk(alice.phoneA, [
        up('prayerPoint', { id: pointId, text: secret('P3 Alice private court case'), updatedAt: T(-30) }),
        up('prayerSession', { id: sesId, date: '2026-12-13', minutes: 5, points: 1, note: secret('P3 Alice heard Psalm 46'), pointIds: [pointId], finishedAt: T(-25) }),
        up('dayTrack', { id: dtId, localDate: '2026-12-13', track: 'bible' }),
        up('graceDay', { id: gdId, localDate: '2026-12-11' }),
        up('highlight', { ...verse('JHN', 3, 16), color: 'tint-green', at: T(-30) }),
        up('bookmark', { ...verse('JHN', 3, 16), at: T(-30) }),
        up('sermonNote', { sermonId: SERMON_ID, stoodOut: secret('P3 Alice note on faith'), updatedAt: T(-30) }),
        up('sermonProgress', { sermonId: SERMON_ID, positionSec: 100, updatedAt: T(-30) }),
        up('planProgress', { planId: PLAN_ID, startedAt: T(-100), done: [1], updatedAt: T(-30) }),
      ]); // prettier-ignore
      const aliceBefore = await pullAll(alice.phoneA);
      const aliceRev = await maxRev(alice.userId);

      const res = await pushOk(bob.phoneA, [
        up('prayerPoint', { id: pointId, text: 'mine now', updatedAt: T(0) }),
        del('prayerPoint', { id: pointId, updatedAt: T(0) }),
        up('prayerSession', { id: sesId, date: '2026-12-13', minutes: 1, points: 0, finishedAt: T(0) }),
        up('prayerSession', { id: newId('ses'), date: '2026-12-13', minutes: 1, points: 1, pointIds: [pointId], finishedAt: T(0) }),
        up('dayTrack', { id: dtId, localDate: '2026-12-12', track: 'bible' }),
        up('graceDay', { id: gdId, localDate: '2026-12-10' }),
        up('inboxItem', { id: inboxId, readAt: T(0) }),
        up('inboxItem', { id: newId('nope'), readAt: T(0) }),
        del('highlight', { ...verse('JHN', 3, 16), at: T(0) }),
        del('bookmark', { ...verse('JHN', 3, 16), at: T(0) }),
        del('sermonNote', { sermonId: SERMON_ID, updatedAt: T(0) }),
        up('sermonProgress', { sermonId: SERMON_ID, positionSec: 5, watchedAt: T(-500), updatedAt: T(0) }),
        up('planProgress', { planId: PLAN_ID, startedAt: T(0), done: [], updatedAt: T(0) }),
        up('preferences', { tracks: [], updatedAt: T(0) }),
      ]); // prettier-ignore
      // Ids are unique per user (approved fix 3): indexes 0–3 are Bob's own rows. Day and grace
      // ids (4, 5) are still global, and another user's is ID_TAKEN.
      expect(res.rejected.map((r) => [r.index, r.reason])).toEqual([
        [4, 'ID_TAKEN'], [5, 'ID_TAKEN'], [6, 'UNKNOWN_INBOX_ITEM'], [7, 'UNKNOWN_INBOX_ITEM'],
      ]); // prettier-ignore
      // Someone else's inbox item looks exactly like one that doesn't exist.
      const [mine, missing] = res.rejected.filter(
        (r) => r.reason === 'UNKNOWN_INBOX_ITEM',
      );
      expect({ ...mine, index: 0, id: '' }).toEqual({
        ...missing,
        index: 0,
        id: '',
      });
      for (const r of res.rejected)
        expect(r.message).toBe(ERROR[r.reason].message);

      // Alice: nothing changed, nothing new to pull.
      expect(await maxRev(alice.userId)).toBe(aliceRev);
      expect(await pullPage(alice.phoneB, aliceBefore.rev)).toMatchObject({
        changes: [],
      });
      const bobs = await pullAll(bob.phoneB);
      expect(JSON.stringify(bobs.changes)).not.toContain('Alice');
      // Bob's own point `pointId` (now a tombstone) and his own session `sesId`.
      expect(fold(bobs.changes).get(`prayerPoint:${pointId}`)?.op).toBe(
        'delete',
      );
      expect(fold(bobs.changes).get(`prayerSession:${sesId}`)?.data).toMatchObject({ minutes: 1, note: '' }); // prettier-ignore
      // Alice's point and session are as she left them.
      const hers = fold((await pullAll(alice.phoneB)).changes);
      expect(hers.get(`prayerPoint:${pointId}`)?.data.text).toBe(
        'P3 Alice private court case',
      );
      expect(hers.get(`prayerSession:${sesId}`)?.data).toMatchObject({ minutes: 5, pointIds: [pointId] }); // prettier-ignore
      expect(
        await prisma.inboxItem.findUniqueOrThrow({ where: { id: inboxId } }),
      ).toMatchObject({ readAt: null });
    });

    // Fixed (approved fix 3: ids unique per user). The app's demo points are `p1` / `p2` on
    // every phone; the second user to upload them used to get ID_TAKEN and lose them.
    it('two users importing the app’s demo prayer point p1 both keep it', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const demo = (who: string) => [
        up('prayerPoint', { id: 'p1', text: `${who}: Peace and focus during my exams`, verses: [{ ref: 'Philippians 4:6–7', suggested: false }], updatedAt: T(-10) }),
        up('prayerSession', { id: 's1', date: '2026-12-13', minutes: 5, points: 1, pointIds: ['p1'], finishedAt: T(-5) }),
      ]; // prettier-ignore
      const [a, b] = await Promise.all([
        importOk(alice.phoneA, demo('Alice')),
        importOk(bob.phoneA, demo('Bob')),
      ]);
      expect(a.rejected).toEqual([]);
      expect(b.rejected).toEqual([]);
      const bobs = fold((await pullAll(bob.phoneB)).changes);
      expect(bobs.get('prayerPoint:p1')?.data.text).toBe(
        'Bob: Peace and focus during my exams',
      );
      expect(bobs.get('prayerSession:s1')?.data.pointIds).toEqual(['p1']);
      const alices = fold((await pullAll(alice.phoneB)).changes);
      expect(alices.get('prayerPoint:p1')?.data.text).toBe(
        'Alice: Peace and focus during my exams',
      );
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('encryption', () => {
    const EMOJI = '🙏🏾✝️👨‍👩‍👧‍👦';
    const RTL = 'אבינו שבשמים · اللهم اشفِ أمي';

    it('no plain text in any column of any table, for emoji, RTL and long text; pull gives it back exactly', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const id = newId('pp');
      const sesId = newId('ses');
      const text = secret(`P3Marker ${EMOJI} ${RTL} heal my mother of cancer`);
      const long = secret(`P3Long-${'🙏'.repeat(990)}-end`); // 1,990 UTF-16 units
      const testimony = secret('P3Testimony she walked out of hospital');
      const noteText = secret(`P3Note \u0000 nul and ‮ override ${EMOJI}`);
      const stood = secret('P3Stood out: faith is the substance');
      const noteVerse = secret('P3 Hebrews eleven one');
      const action = secret('P3Action: call Kemi');
      await pushOk(phoneA, [
        up('prayerPoint', { id, text, verses: [{ ref: 'Jeremiah 30:17', suggested: true }], testimony, answeredAt: T(-1), updatedAt: T(-2) }),
        up('prayerPoint', { id: newId('pp'), text: long, updatedAt: T(-2) }),
        up('prayerSession', { id: sesId, date: '2026-12-13', minutes: 5, points: 1, note: noteText, pointIds: [id], finishedAt: T(-1) }),
        up('sermonNote', { sermonId: SERMON_ID, stoodOut: stood, verses: [noteVerse], action, updatedAt: T(-1) }),
      ]); // prettier-ignore
      await expectNotStored(userId, [
        'P3Marker', 'P3Long', 'P3Testimony', 'P3Note', 'P3Stood', 'P3 Hebrews', 'P3Action',
        EMOJI, 'اللهم', 'cancer', 'walked out', 'Kemi', 'override',
      ]); // prettier-ignore
      // Themes are plain tags (allowed), never words from the text.
      const point = await prisma.prayerPoint.findFirstOrThrow({ where: { id } });
      expect(point.themes).toEqual(expect.arrayContaining(['healing', 'family']));
      for (const t of point.themes) expect(t).toMatch(/^[a-z]+$/);

      const state = fold((await pullAll(phoneB)).changes);
      expect(state.get(`prayerPoint:${id}`)?.data).toMatchObject({ text, testimony });
      expect([...state.values()].some((c) => c.data.text === long)).toBe(true);
      expect(state.get(`prayerSession:${sesId}`)?.data.note).toBe(noteText);
      expect(state.get(`sermonNote:${SERMON_ID}`)?.data).toMatchObject({ stoodOut: stood, verses: [noteVerse], action });
    }); // prettier-ignore

    it('64 KB of text is refused for that change only; nothing of it is stored or echoed', async () => {
      const { userId, phoneA } = await newUser();
      const huge = secret(`P3Huge ${'x'.repeat(64 * 1024)}`);
      const res = await pushOk(phoneA, [
        up('prayerPoint', { id: newId('pp'), text: huge, updatedAt: T(-1) }),
        up('prayerPoint', { id: newId('pp'), text: 'ok', testimony: huge, updatedAt: T(-1) }),
        up('prayerSession', { id: newId('ses'), date: '2026-12-13', minutes: 1, points: 0, note: huge, finishedAt: T(-1) }),
        up('sermonNote', { sermonId: SERMON_ID, action: huge, updatedAt: T(-1) }),
        up('milestone', { days: 7 }),
      ]); // prettier-ignore
      expect(res.applied).toBe(1);
      expect(res.rejected.map((r) => r.reason)).toEqual(
        Array(4).fill('VALIDATION_FAILED'),
      );
      expect(JSON.stringify(res)).not.toContain('P3Huge');
      await expectNotStored(userId, ['P3Huge']);
    });

    it('pull still decrypts after the user’s key is dropped from the cache (and after a push reloads it)', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const id = newId('pp');
      await pushOk(phoneA, [up('prayerPoint', { id, text: 'Cache test', updatedAt: T(-1) })]);
      crypto.forget(userId);
      expect(fold((await pullAll(phoneB)).changes).get(`prayerPoint:${id}`)?.data.text).toBe('Cache test');
      crypto.forget(userId);
      await pushOk(phoneA, [up('prayerPoint', { id, text: 'Cache test 2', updatedAt: T(0) })]);
      crypto.forget(userId);
      expect(fold((await pullAll(phoneB)).changes).get(`prayerPoint:${id}`)?.data.text).toBe('Cache test 2');
    }); // prettier-ignore

    it('corrupted ciphertext of every kind is left out; every other row pulls and the cursor moves past', async () => {
      const { userId, phoneA } = await newUser();
      const good = newId('pp');
      const bad = Array.from({ length: 5 }, () => newId('pp'));
      const sesId = newId('ses');
      await pushOk(phoneA, [
        up('prayerPoint', { id: good, text: 'Good', updatedAt: T(-5) }),
        ...bad.map((id) => up('prayerPoint', { id, text: 'Soon broken', testimony: 't', updatedAt: T(-5) })),
        up('prayerSession', { id: sesId, date: '2026-12-13', minutes: 1, points: 0, note: 'n', finishedAt: T(-5) }),
        up('sermonNote', { sermonId: SERMON_ID, verses: ['v'], updatedAt: T(-5) }),
        up('milestone', { days: 7 }),
      ]); // prettier-ignore
      const valid = await prisma.prayerPoint.findFirstOrThrow({ where: { id: bad[0] } });
      const flipped = Buffer.from(valid.textEnc);
      flipped[flipped.length - 1] ^= 1;
      const version = Buffer.from(valid.textEnc);
      version[0] = 0xff;
      const breakages: Prisma.PrayerPointUpdateManyMutationInput[] = [
        { textEnc: Buffer.from([1, 2, 3]) },
        { textEnc: Buffer.alloc(0) },
        { textEnc: flipped },
        { textEnc: version },
        // Right key, wrong field (moved from another column).
        { testimonyEnc: valid.textEnc },
      ];
      for (const [i, data] of breakages.entries()) {
        await prisma.prayerPoint.updateMany({ where: { id: bad[i] }, data });
      }
      await prisma.prayerSession.updateMany({
        where: { id: sesId },
        data: { noteEnc: await crypto.encryptFor(userId, 'n', 'prayerPoint.text') },
      });
      await prisma.sermonNote.update({
        where: { userId_sermonId: { userId, sermonId: SERMON_ID } },
        data: { versesEnc: await crypto.encryptFor(userId, '{"not":"a list"}', 'sermonNote.verses') },
      });
      const start = logLines.length;
      const { changes, rev } = await pullAll(phoneA, '0', 3);
      expect(ofType(changes, 'prayerPoint').map((c) => c.data.id)).toEqual([good]);
      expect(ofType(changes, 'prayerSession')).toEqual([]);
      expect(ofType(changes, 'sermonNote')).toEqual([]);
      expect(ofType(changes, 'milestone')).toHaveLength(1);
      expect(BigInt(rev)).toBe(BigInt(await maxRev(userId)));
      const logged = logLines.slice(start).join('\n');
      for (const id of bad) expect(logged).toContain(`Left prayerPoint ${id} out of a pull`);
      expect(logged).not.toContain('Soon broken');
    }); // prettier-ignore

    it('a user whose data key no longer unwraps: pull leaves private rows out; a push refuses its private changes (KEY_UNAVAILABLE) and applies the rest', async () => {
      const { userId, phoneA } = await newUser();
      await pushOk(phoneA, [up('prayerPoint', { id: newId('pp'), text: 'Before', updatedAt: T(-5) }), up('milestone', { days: 7 })]); // prettier-ignore
      await prisma.user.update({
        where: { id: userId },
        data: { dekWrapped: Buffer.alloc(60, 7) },
      });
      crypto.forget(userId);
      const { changes } = await pullAll(phoneA);
      expect(ofType(changes, 'prayerPoint')).toEqual([]);
      expect(ofType(changes, 'milestone')).toHaveLength(1);
      // Public-only pushes are fine (the key is never loaded).
      await pushOk(phoneA, [up('milestone', { days: 30 })]);
      const res = await pushOk(phoneA, [
        up('milestone', { days: 100 }),
        up('prayerPoint', { id: newId('pp'), text: secret('P3 dek broken text'), updatedAt: T(0) }),
        up('sermonNote', { sermonId: SERMON_ID, stoodOut: secret('P3 dek broken note'), updatedAt: T(0) }),
        up('prayerSession', { id: newId('ses'), date: '2026-12-13', minutes: 2, points: 0, note: secret('P3 dek broken session'), finishedAt: T(0) }),
        // A delete needs no key for a note (nothing to encrypt): applied.
        del('sermonNote', { sermonId: SERMON_2, updatedAt: T(0) }),
      ]); // prettier-ignore
      expect(res.applied).toBe(2);
      expect(res.rejected.map((r) => [r.index, r.reason])).toEqual([[1, 'KEY_UNAVAILABLE'], [2, 'KEY_UNAVAILABLE'], [3, 'KEY_UNAVAILABLE']]); // prettier-ignore
      expect(await prisma.milestoneSeen.count({ where: { userId } })).toBe(3);
      expect(await prisma.prayerPoint.count({ where: { userId } })).toBe(1);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('validation', () => {
    const MARK = 'P3EchoMarker';
    const bad: [string, unknown, string?][] = [
      ['change is null', null],
      ['change is a string', MARK],
      ['type is a number', { type: 7, op: 'upsert', data: {} }],
      ['unknown type (its name is echoed in `type`, nothing else)', { type: 'hack', op: 'upsert', data: {} }, 'UNKNOWN_CHANGE_TYPE'],
      ['type __proto__', { type: '__proto__', op: 'upsert', data: {} }, 'UNKNOWN_CHANGE_TYPE'],
      ['type constructor', { type: 'constructor', op: 'upsert', data: {} }, 'UNKNOWN_CHANGE_TYPE'],
      ['op missing', { type: 'milestone', data: { days: 7 } }],
      ['op delete on add-only type', { type: 'dayTrack', op: 'delete', data: { localDate: '2026-12-13', track: 'bible' } }],
      ['data missing', { type: 'highlight', op: 'upsert' }],
      ['data null', { type: 'preferences', op: 'upsert', data: null }],
      ['data an array', { type: 'preferences', op: 'upsert', data: [] }],
      ['milestone 8', up('milestone', { days: 8 })],
      ['milestone "7"', up('milestone', { days: '7' })],
      ['dayTrack bad track', up('dayTrack', { localDate: '2026-12-13', track: MARK })],
      ['dayTrack date 2026-02-30', up('dayTrack', { localDate: '2026-02-30', track: 'bible' })],
      ['dayTrack date 2026-13-01', up('dayTrack', { localDate: '2026-13-01', track: 'bible' })],
      ['dayTrack date 2026-12-1', up('dayTrack', { localDate: '2026-12-1', track: 'bible' })],
      ['dayTrack date 20261213', up('dayTrack', { localDate: '20261213', track: 'bible' })],
      ['dayTrack date with time', up('dayTrack', { localDate: '2026-12-13T00:00:00Z', track: 'bible' })],
      ['dayTrack date empty', up('dayTrack', { localDate: '', track: 'bible' })],
      ['dayTrack date padded', up('dayTrack', { localDate: ' 2026-12-13', track: 'bible' })],
      ['dayTrack date a number', up('dayTrack', { localDate: 20261213, track: 'bible' })],
      ['graceDay bad date', up('graceDay', { localDate: '2026-12-32' })],
      ['session bad date', up('prayerSession', { id: 'x1', date: '2026-00-10', minutes: 1, points: 0, finishedAt: null })],
      ['dayTrack id too long', up('dayTrack', { id: 'a'.repeat(65), localDate: '2026-12-13', track: 'bible' })],
      ['dayTrack id with slash', up('dayTrack', { id: '../etc', localDate: '2026-12-13', track: 'bible' })],
      ['highlight lowercase book', up('highlight', { ...verse('jhn', 3, 16), color: 'tint-green', at: T(0) })],
      ['highlight unknown book', up('highlight', { ...verse('XYZ', 1, 1), color: 'tint-green', at: T(0) })],
      ['highlight chapter 0', up('highlight', { ...verse('GEN', 0, 1), color: 'tint-green', at: T(0) })],
      ['highlight chapter past the book', up('highlight', { ...verse('JUD', 2, 1), color: 'tint-green', at: T(0) })],
      ['highlight chapter "3"', up('highlight', { book: 'JHN', chapter: '3', verse: 16, color: 'tint-green', at: T(0) })],
      ['highlight verse 0', up('highlight', { ...verse('GEN', 1, 0), color: 'tint-green', at: T(0) })],
      ['highlight verse -1', up('highlight', { ...verse('GEN', 1, -1), color: 'tint-green', at: T(0) })],
      ['highlight verse 177', up('highlight', { ...verse('PSA', 119, 177), color: 'tint-green', at: T(0) })],
      ['highlight verse 1.5', up('highlight', { ...verse('GEN', 1, 1.5), color: 'tint-green', at: T(0) })],
      ['highlight colour red', up('highlight', { ...verse('GEN', 1, 1), color: 'red', at: T(0) })],
      ['highlight time without zone', up('highlight', { ...verse('GEN', 1, 1), color: 'tint-green', at: '2026-12-13T10:00:00' })],
      ['highlight time "yesterday"', up('highlight', { ...verse('GEN', 1, 1), color: 'tint-green', at: 'yesterday' })],
      ['highlight time a number', up('highlight', { ...verse('GEN', 1, 1), color: 'tint-green', at: 1765620000000 })],
      ['highlight delete chapter past the book', del('highlight', { ...verse('OBA', 2, 1), at: T(0) })],
      ['bookmark verse 0', up('bookmark', { ...verse('GEN', 1, 0), at: T(0) })],
      ['chapterRead chapter 151', up('chapterRead', { book: 'PSA', chapter: 151 })],
      ['biblePosition chapter -1', up('biblePosition', { book: 'GEN', chapter: -1, updatedAt: T(0) })],
      ['sermonProgress position -1', up('sermonProgress', { sermonId: SERMON_ID, positionSec: -1, updatedAt: T(0) })],
      ['sermonProgress id with space', up('sermonProgress', { sermonId: 'a b', updatedAt: T(0) })],
      ['planProgress 367 days', up('planProgress', { planId: PLAN_ID, startedAt: T(0), done: Array.from({ length: 367 }, (_, i) => (i % 366) + 1), updatedAt: T(0) })],
      ['planProgress day 0', up('planProgress', { planId: PLAN_ID, startedAt: T(0), done: [0], updatedAt: T(0) })],
      ['inboxItem without times', up('inboxItem', { id: 'x' })],
      ['preferences 4 tracks', up('preferences', { tracks: ['bible', 'bible', 'prayer', 'sermons'], updatedAt: T(0) })],
      ['preferences 4 wearing', up('preferences', { wearing: ['a', 'b', 'c', 'd'], updatedAt: T(0) })],
      ['preferences wearing uppercase', up('preferences', { wearing: [MARK], updatedAt: T(0) })],
      ['preferences prayer minutes 0', up('preferences', { prayerSettings: { minutes: 0, splitRounds: false, gentleBell: true, keepScreenOn: true }, updatedAt: T(0) })],
      ['preferences prayer minutes 1441', up('preferences', { prayerSettings: { minutes: 1441, splitRounds: false, gentleBell: true, keepScreenOn: true }, updatedAt: T(0) })],
      ['preferences without updatedAt', up('preferences', { theme: 'dark' })],
      ['point empty text', up('prayerPoint', { id: 'x2', text: '   ', updatedAt: T(0) })],
      ['point text 2,001', up('prayerPoint', { id: 'x3', text: `${MARK}${'y'.repeat(2001)}`, updatedAt: T(0) })],
      ['point text a number', up('prayerPoint', { id: 'x4', text: 42, updatedAt: T(0) })],
      ['point 21 verses', up('prayerPoint', { id: 'x5', text: 'a', verses: Array(21).fill({ ref: 'John 3:16', suggested: true }), updatedAt: T(0) })],
      ['point verse not an object', up('prayerPoint', { id: 'x6', text: 'a', verses: [`${MARK} 1:1`], updatedAt: T(0) })],
      ['point delete without updatedAt', del('prayerPoint', { id: 'x10' })],
      ['session minutes 1441', up('prayerSession', { id: 'x11', date: '2026-12-13', minutes: 1441, points: 0, finishedAt: null })],
      ['session minutes -1', up('prayerSession', { id: 'x12', date: '2026-12-13', minutes: -1, points: 0, finishedAt: null })],
      ['session finishedAt missing', up('prayerSession', { id: 'x13', date: '2026-12-13', minutes: 1, points: 0 })],
      ['session 201 pointIds', up('prayerSession', { id: 'x14', date: '2026-12-13', minutes: 1, points: 0, pointIds: Array.from({ length: 201 }, (_, i) => `p${i}`), finishedAt: null })],
      ['session delete', del('prayerSession', { id: 'x15' })],
      ['note 31 verses', up('sermonNote', { sermonId: SERMON_ID, verses: Array(31).fill('v'), updatedAt: T(0) })],
      ['note verse 101 chars', up('sermonNote', { sermonId: SERMON_ID, verses: ['v'.repeat(101)], updatedAt: T(0) })],
      ['note stoodOut 5,001', up('sermonNote', { sermonId: SERMON_ID, stoodOut: `${MARK}${'s'.repeat(5001)}`, updatedAt: T(0) })],
      ['note stoodOut an object', up('sermonNote', { sermonId: SERMON_ID, stoodOut: { $ne: 1 }, updatedAt: T(0) })],
    ]; // prettier-ignore

    it(`every malformed change is refused on its own (${bad.length} kinds), with a fixed message that never echoes input`, async () => {
      const { userId, phoneA } = await newUser();
      const good = up('milestone', { days: 7 });
      const res = await pushOk(phoneA, [good, ...bad.map(([, c]) => c), good]);
      expect(res.applied).toBe(2);
      const got = res.rejected.map((r) => [bad[r.index - 1]?.[0], r.reason]);
      expect(got).toEqual(
        bad.map(([name, , code]) => [name, code ?? 'VALIDATION_FAILED']),
      );
      const known = new Set<string>(Object.values(ERROR).map((e) => e.message));
      for (const r of res.rejected) {
        expect(r.message).not.toContain(MARK);
        // A schema's own friendly message, or the fixed one for the code.
        expect(
          known.has(r.message) || /^(Please|That|Send)/.test(r.message),
        ).toBe(true);
      }
      expect(JSON.stringify(res)).not.toContain(MARK);
      expect(await prisma.prayerPoint.count({ where: { userId } })).toBe(0);
    });

    it('a point’s unreadable verses are dropped and the point kept (approved fix 4); never echoed or stored', async () => {
      const { userId, phoneA } = await newUser();
      const id = newId('pp');
      const r = await pushOk(phoneA, [
        up('prayerPoint', { id, text: 'Keep me too', verses: [
          { ref: 'Genesis 1:0', suggested: true }, { ref: 'Jude 2:1', suggested: true },
          { ref: `${MARK} 1:1`, suggested: true }, { ref: 'Genesis 1:0001', suggested: false },
          { ref: `${MARK} ${'z'.repeat(80)} 1:1`, suggested: true },
        ], updatedAt: T(0) }),
      ]); // prettier-ignore
      expect(r).toMatchObject({ applied: 1, rejected: [] });
      const point = fold((await pullAll(phoneA)).changes).get(
        `prayerPoint:${id}`,
      );
      // "Genesis 1:0001" reads as the app's parseRef reads it.
      expect(point?.data.verses).toEqual([
        { ref: 'Genesis 1:1', suggested: false },
      ]);
      await expectNotStored(userId, [MARK]);
      expect(logLines.join('\n')).not.toContain(MARK);
    });

    it('extra fields are dropped, never stored or pulled back', async () => {
      const { userId, phoneA } = await newUser();
      const extra = secret('P3ExtraFieldSecret');
      const r = await pushOk(phoneA, [
        { type: 'highlight', op: 'upsert', data: { ...verse('GEN', 1, 1), color: 'tint-green', at: T(0), userId: 'someone-else', rev: '1', note: extra }, extra },
        { type: 'prayerPoint', op: 'upsert', data: { id: newId('pp'), text: 'a', updatedAt: T(0), userId: 'x', themes: ['purity'], deletedAt: null, hidden: extra } },
        { type: 'preferences', op: 'upsert', data: { updatedAt: T(0), userId: 'x', __proto__: { theme: 'dark' }, constructor: extra } },
      ]); // prettier-ignore
      expect(r.rejected).toEqual([]);
      const { changes } = await pullAll(phoneA);
      expect(JSON.stringify(changes)).not.toContain(extra);
      expect(fold(changes).get('preferences')?.data.theme).toBe('system');
      expect(
        (await prisma.prayerPoint.findFirstOrThrow({ where: { userId } }))
          .themes,
      ).toEqual([]);
      await expectNotStored(userId, [extra]);
    });

    it('500 changes go through; 501 is a 400 that applies nothing', async () => {
      const { userId, phoneA } = await newUser();
      const many = (n: number) =>
        Array.from({ length: n }, () => up('milestone', { days: 7 }));
      expectError(await push(phoneA, many(501)), 400, 'VALIDATION_FAILED');
      expect(await prisma.milestoneSeen.count({ where: { userId } })).toBe(0);
      expect((await pushOk(phoneA, many(500))).applied).toBe(500);
      expectError(await push(phoneA, 'not a list'), 400, 'VALIDATION_FAILED');
      expectError(await http().post('/v1/sync/push').set('Authorization', `Bearer ${phoneA}`).send({}), 400, 'VALIDATION_FAILED'); // prettier-ignore
    });

    it('body size: exactly 2 MB is read on /sync/push, one byte more is 413; other routes stop at 100 KB', async () => {
      const { phoneA } = await newUser();
      const body = (size: number) => {
        const shell = JSON.stringify({ changes: [{ type: 'milestone', op: 'upsert', data: { days: 7 }, pad: '' }] });
        return shell.replace('"pad":""', `"pad":"${'x'.repeat(size - shell.length)}"`);
      };
      const send = (size: number, path = '/v1/sync/push', method: 'post' | 'patch' = 'post') =>
        http()[method](path).set('Authorization', `Bearer ${phoneA}`).set('Content-Type', 'application/json').send(body(size));
      const limit = 2 * 1024 * 1024;
      expect(body(limit)).toHaveLength(limit);
      expect((await send(limit)).status).toBe(200);
      expectError(await send(limit + 1), 413, 'PAYLOAD_TOO_LARGE');
      expectError(await send(100 * 1024 + 1, '/v1/me', 'patch'), 413, 'PAYLOAD_TOO_LARGE');
      expectError(await send(100 * 1024 + 1, '/v1/auth/sign-in'), 413, 'PAYLOAD_TOO_LARGE');
    }); // prettier-ignore

    it('/sync/push checks the access token before reading up to 2 MB of JSON', async () => {
      const garbage = `{"changes":[${'1,'.repeat(900_000)}`;
      const res = await http().post('/v1/sync/push').set('Content-Type', 'application/json').send(garbage);
      // A 401 rather than 400 (bad JSON) proves the body wasn't parsed.
      expectError(res, 401, 'UNAUTHORIZED');
      const forged = await http().post('/v1/sync/push').set('Authorization', 'Bearer not.a.token').set('Content-Type', 'application/json').send(garbage);
      expectError(forged, 401, 'UNAUTHORIZED');
      // Signed in: bad JSON is still a 400 (and over 2 MB a 413, tested above).
      const { phoneA } = await newUser();
      const bad = await http().post('/v1/sync/push').set('Authorization', `Bearer ${phoneA}`).set('Content-Type', 'application/json').send(garbage);
      expectError(bad, 400, 'BAD_REQUEST');
    }); // prettier-ignore

    it('X-Sync-Import: only the exact value `initial` (or no header) is taken', async () => {
      const { userId, phoneA } = await newUser();
      for (const value of ['Initial', 'INITIAL', 'true', '1', '', 'initial,initial', 'initial; v=2']) {
        const res = await push(phoneA, [up('milestone', { days: 7 })], value);
        expect({ value, status: res.status, code: errorOf(res)?.code }).toEqual({ value, status: 400, code: 'VALIDATION_FAILED' });
      }
      // Two header lines reach the app joined as "initial, initial": refused too.
      const twice = await http().post('/v1/sync/push').set('Authorization', `Bearer ${phoneA}`)
        .set('X-Sync-Import', 'initial, initial').send({ changes: [] });
      expectError(twice, 400, 'VALIDATION_FAILED');
      expect(await prisma.milestoneSeen.count({ where: { userId } })).toBe(0);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).localImportAt).toBeNull();
      // Header names are case-insensitive; surrounding spaces are trimmed by HTTP itself.
      const lower = await http().post('/v1/sync/push').set('Authorization', `Bearer ${phoneA}`)
        .set('x-sync-import', ' initial ').send({ changes: [up('dayTrack', { localDate: '2025-01-01', track: 'bible' })] });
      expect(lower.status).toBe(200);
      expect(dataOf<PushResult>(lower).rejected).toEqual([]);
    }); // prettier-ignore

    it('pull `since` and `limit`: anything but a plain number in range is a 400', async () => {
      const { phoneA } = await newUser();
      for (const since of ['-1', 'abc', '1.5', '1e3', ' 1', '0x10', '', '99999999999999999999', '9223372036854775808']) {
        const res = await pull(phoneA, { since });
        expect({ since, status: res.status, code: errorOf(res)?.code }).toEqual({ since, status: 400, code: 'VALIDATION_FAILED' });
      }
      const max = await pullPage(phoneA, '9223372036854775807');
      expect(max).toEqual({ changes: [], rev: '9223372036854775807', hasMore: false });
      expect((await pullPage(phoneA, '000')).changes).toHaveLength(1);
      const arr = await http().get('/v1/sync/pull?since=1&since=2').set('Authorization', `Bearer ${phoneA}`);
      expectError(arr, 400, 'VALIDATION_FAILED');
      for (const limit of ['0', '1001', 'abc', '-1', '1.5', '']) {
        const res = await pull(phoneA, { since: '0', limit });
        expect({ limit, status: res.status }).toEqual({ limit, status: 400 });
      }
      const one = await pullPage(phoneA, '0', 1);
      expect(one.changes).toHaveLength(1);
      for (const full of ['true', '0', '', 'yes']) {
        const res = await pull(phoneA, { since: '0', full });
        expect({ full, status: res.status }).toEqual({ full, status: 400 });
      }
      expect((await pull(phoneA, { since: '0', full: '1' })).status).toBe(200);
    }); // prettier-ignore
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('streak in the push response', () => {
    type Case = {
      name: string;
      input: { plan: string[]; done: Record<string, string[]>; graceUsed: string[]; today: string; timeZone?: string; now?: string };
      expected: { streak: number; todayFull: boolean; graceDaysLeft: number };
    }; // prettier-ignore
    const fixture = JSON.parse(
      readFileSync(join(__dirname, 'fixtures/streak-cases.json'), 'utf8'),
    ) as { cases: Case[] };

    it(`every shared streak case, pushed through a first sign-in upload, gives the expected streak (${fixture.cases.length} cases)`, async () => {
      const mismatches: unknown[] = [];
      for (const c of fixture.cases) {
        const zone = c.input.timeZone ?? 'Africa/Lagos';
        now = new Date(c.input.now ?? `${c.input.today}T11:00:00.000Z`);
        expect(localToday(zone, now)).toBe(c.input.today);
        const { phoneA } = await newUser(zone);
        const changes: Change[] = [
          up('preferences', { tracks: c.input.plan, updatedAt: new Date(now.getTime() - 60_000).toISOString() }),
          ...Object.entries(c.input.done).flatMap(([localDate, tracks]) => tracks.map((track) => up('dayTrack', { localDate, track }))),
          ...c.input.graceUsed.map((localDate) => up('graceDay', { localDate })),
        ]; // prettier-ignore
        const r = await importOk(phoneA, changes);
        const got = { streak: r.streak.current, todayFull: r.streak.todayFull, graceDaysLeft: r.streak.graceDaysLeft, today: r.streak.today };
        const want = { streak: c.expected.streak, todayFull: c.expected.todayFull, graceDaysLeft: c.expected.graceDaysLeft, today: c.input.today };
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          mismatches.push({ name: c.name, got, want, rejected: r.rejected.map((x) => `${x.id}:${x.reason}`) });
        }
      } // prettier-ignore
      expect(mismatches).toEqual([]);
    });

    it('London across both DST changes: today and the streak follow the local day', async () => {
      const { userId, phoneA } = await newUser('Europe/London');
      const tracks = (d: string) => [up('dayTrack', { localDate: d, track: 'bible' }), up('dayTrack', { localDate: d, track: 'prayer' })];
      // 2027-03-28 01:00 UTC clocks go forward. 00:30 UTC is still 00:30 GMT on the 28th.
      now = new Date('2027-03-28T00:30:00Z');
      await prisma.user.update({ where: { id: userId }, data: { createdAt: now } }); // inside the 30-day import window
      let r = await importOk(phoneA, [...tracks('2027-03-26'), ...tracks('2027-03-27'), ...tracks('2027-03-28')]);
      expect(r.streak).toMatchObject({ today: '2027-03-28', current: 3, todayFull: true });
      now = new Date('2027-03-28T23:30:00Z'); // 00:30 BST on the 29th
      r = await pushOk(phoneA, []);
      expect(r.streak).toMatchObject({ today: '2027-03-29', current: 3, todayFull: false });
      now = new Date('2027-03-29T22:59:00Z'); // 23:59 BST, still the 29th
      r = await pushOk(phoneA, []);
      expect(r.streak.today).toBe('2027-03-29');
      // 2026-10-25 01:00 UTC clocks go back. 23:30 UTC on the 24th is 00:30 BST on the 25th.
      const autumn = await newUser('Europe/London');
      now = new Date('2026-10-24T23:30:00Z');
      r = await importOk(autumn.phoneA, [...tracks('2026-10-23'), ...tracks('2026-10-24'), ...tracks('2026-10-25')]);
      expect(r.streak).toMatchObject({ today: '2026-10-25', current: 3, todayFull: true });
      // Same as streak.ts on the stored rows.
      const rows = await prisma.dayTrack.findMany({ where: { userId } });
      now = new Date('2027-03-29T22:59:00Z');
      expect(streakSummaryInZone({ plan: ['BIBLE', 'PRAYER'], done: doneByDay(rows.map((d) => ({ localDate: localDateFromDb(d.localDate), track: d.track }))), graceUsed: [] }, 'Europe/London', now))
        .toMatchObject({ today: '2027-03-29', current: 3 });
    }); // prettier-ignore

    it('a user who flies: today and the date window follow the time zone they report', async () => {
      const { userId, phoneA } = await newUser(); // Lagos
      now = new Date('2026-12-13T23:30:00Z'); // 00:30 on the 14th in Lagos
      let r = await pushOk(phoneA, [up('dayTrack', { localDate: '2026-12-14', track: 'bible' })]);
      expect(r.streak.today).toBe('2026-12-14');
      expect(r.rejected).toEqual([]);
      // Lands in Los Angeles (15:30 on the 13th) and the app reports the new zone.
      await prisma.user.update({ where: { id: userId }, data: { timezone: 'America/Los_Angeles' } });
      r = await pushOk(phoneA, [
        up('dayTrack', { localDate: '2026-12-14', track: 'bible' }), // already there
        up('dayTrack', { localDate: '2026-12-14', track: 'sermons' }), // today + 1: allowed
        up('dayTrack', { localDate: '2026-12-15', track: 'bible' }), // today + 2
        up('dayTrack', { localDate: '2026-12-10', track: 'bible' }), // today - 3: allowed
        up('dayTrack', { localDate: '2026-12-09', track: 'bible' }), // today - 4
      ]);
      expect(r.streak.today).toBe('2026-12-13');
      expect(r.rejected.map((x) => [x.index, x.reason])).toEqual([[2, 'DATE_IN_FUTURE'], [4, 'DATE_TOO_OLD']]);
      // Then Tokyo: already the 14th there (08:30 on the 14th).
      await prisma.user.update({ where: { id: userId }, data: { timezone: 'Asia/Tokyo' } });
      r = await pushOk(phoneA, [up('dayTrack', { localDate: '2026-12-15', track: 'bible' })]);
      expect(r.streak.today).toBe('2026-12-14');
      expect(r.rejected).toEqual([]);
    }); // prettier-ignore

    it('month boundary: the grace day for 31 December is spent in January, so January still shows 2 left (3 spent in January in all)', async () => {
      const { phoneA } = await newUser();
      // Plan: Bible and sermons (a Prayer tick would need a session on a normal push).
      const both = (d: string) => [up('dayTrack', { localDate: d, track: 'bible' }), up('dayTrack', { localDate: d, track: 'sermons' })];
      const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => new Date(new Date(`${from}T00:00:00Z`).getTime() + i * DAY).toISOString().slice(0, 10));
      now = new Date('2026-12-31T11:00:00Z');
      const dec = days('2026-12-01', 30).filter((d) => d !== '2026-12-10' && d !== '2026-12-20');
      let r = await importOk(phoneA, [up('preferences', { tracks: ['bible', 'sermons'], updatedAt: T(-60) }), ...dec.flatMap(both), up('graceDay', { localDate: '2026-12-10' }), up('graceDay', { localDate: '2026-12-20' })]);
      expect(r.rejected).toEqual([]);
      expect(r.streak).toMatchObject({ current: 30, graceDaysLeft: 0 });
      // 1 January: 31 December was missed; the app spends a grace day on it.
      now = new Date('2027-01-01T11:00:00Z');
      r = await pushOk(phoneA, [up('graceDay', { localDate: '2026-12-31' }), ...both('2027-01-01')]);
      expect(r.rejected).toEqual([]);
      expect(r.streak).toMatchObject({ today: '2027-01-01', current: 32, graceDaysLeft: 2 });
      // Two more in January are still allowed.
      for (const [day, gap] of [['2027-01-03', '2027-01-02'], ['2027-01-05', '2027-01-04']] as const) {
        now = new Date(`${day}T11:00:00Z`);
        r = await pushOk(phoneA, [up('graceDay', { localDate: gap }), ...both(day)]);
        expect(r.rejected).toEqual([]);
      }
      expect(r.streak).toMatchObject({ current: 36, graceDaysLeft: 0 });
    }); // prettier-ignore

    it('importing two years of done days: the streak counts all of them', async () => {
      const { userId, phoneA } = await newUser();
      const days = Array.from({ length: 730 }, (_, i) => new Date(NOW.getTime() - i * DAY).toISOString().slice(0, 10));
      const changes = days.flatMap((d) => [up('dayTrack', { localDate: d, track: 'bible' }), up('dayTrack', { localDate: d, track: 'prayer' })]);
      let r: PushResult | undefined;
      for (let i = 0; i < changes.length; i += 500) r = await importOk(phoneA, changes.slice(i, i + 500));
      expect(r!.rejected).toEqual([]);
      expect(r!.streak).toMatchObject({ today: '2026-12-13', current: 730, todayFull: true });
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(1460);
    }); // prettier-ignore
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('first sign-in upload: known issues', () => {
    // Fixed (approved fix 2: import only within 30 days of sign-up). A user could run the
    // "first" upload a year after signing up and backfill a whole lost streak.
    it('an import long after sign-up is refused (409 IMPORT_WINDOW_CLOSED); 30 days is still fine', async () => {
      const { userId, phoneA } = await newUser();
      await prisma.user.update({ where: { id: userId }, data: { createdAt: new Date(NOW.getTime() - 365 * DAY) } });
      const res = await push(phoneA, [up('dayTrack', { localDate: '2026-01-01', track: 'bible' })], 'initial');
      expectError(res, 409, 'IMPORT_WINDOW_CLOSED');
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(0);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).localImportAt).toBeNull();
      // The same changes as a normal push: the old day is out of the window.
      expect((await pushOk(phoneA, [up('dayTrack', { localDate: '2026-01-01', track: 'bible' })])).rejected[0].reason).toBe('DATE_TOO_OLD');
      const young = await newUser();
      await prisma.user.update({ where: { id: young.userId }, data: { createdAt: new Date(NOW.getTime() - 30 * DAY) } });
      expect((await importOk(young.phoneA, [up('dayTrack', { localDate: '2026-01-01', track: 'bible' })])).rejected).toEqual([]);
    }); // prettier-ignore

    it('an empty import doesn’t stamp the user: the real upload two hours later still goes through, once', async () => {
      const { userId, phoneA } = await newUser();
      await importOk(phoneA, []);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).localImportAt).toBeNull();
      now = new Date(NOW.getTime() + 2 * 3600_000);
      expect((await importOk(phoneA, [up('dayTrack', { localDate: '2026-11-01', track: 'bible' })])).rejected).toEqual([]);
      now = new Date(NOW.getTime() + 4 * 3600_000);
      expectError(await push(phoneA, [up('dayTrack', { localDate: '2026-11-02', track: 'bible' })], 'initial'), 409, 'IMPORT_ALREADY_DONE');
    }); // prettier-ignore

    // Fixed (approved fix 4: a bad verse is dropped, the point kept). The app's parseRef doesn't
    // bound the end verse, so "Psalm 119:170–180" can exist on a phone; the whole point (and its
    // text) used to be refused.
    it('a point with one bad verse is kept, without that verse', async () => {
      const { phoneA } = await newUser();
      const id = newId('pp');
      const r = await pushOk(phoneA, [
        up('prayerPoint', { id, text: 'Keep me', verses: [{ ref: 'Psalm 119:170–180', suggested: false }, { ref: 'John 3:16', suggested: true }], updatedAt: T(0) }),
      ]); // prettier-ignore
      expect(r.rejected).toEqual([]);
      const state = fold((await pullAll(phoneA)).changes);
      expect(state.get(`prayerPoint:${id}`)?.data).toMatchObject({ text: 'Keep me', verses: [{ ref: 'John 3:16', suggested: true }] }); // prettier-ignore
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('cleanup job', () => {
    // Fixed (approved fix 1: purge by server time, plus a resync signal). The 90 days were
    // counted from the phone's `at`, so a delete made today with an old time was purged at the
    // next run, before the user's other phones pulled it.
    it('a delete sent today with an old time survives the next run, so other phones still pull it', async () => {
      const { phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [up('highlight', { ...verse('JHN', 11, 35), color: 'tint-green', at: T(-200 * 24 * 60) })]);
      const { rev } = await pullAll(phoneB);
      await pushOk(phoneA, [del('highlight', { ...verse('JHN', 11, 35), at: T(-100 * 24 * 60) })]);
      await cleanup.run(NOW);
      const later = await pullAll(phoneB, rev);
      expect(fold(later.changes).get('highlight:JHN.11.35')?.op).toBe('delete');
    }); // prettier-ignore

    it('a phone that missed a purged delete is told to resync; after a full pull from 0 it isn’t asked again', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [
        up('highlight', { ...verse('JHN', 11, 35), color: 'tint-green', at: T(-10) }),
        up('bookmark', { ...verse('JHN', 11, 35), at: T(-10) }),
      ]); // prettier-ignore
      const { rev: stale } = await pullAll(phoneB);
      // Deleted 100 days ago by the server's clock; phone B never pulled it.
      await pushOk(phoneA, [del('highlight', { ...verse('JHN', 11, 35), at: T(-5) })]);
      const deleted = await prisma.highlight.findFirstOrThrow({ where: { userId } });
      await prisma.highlight.updateMany({ where: { userId }, data: { tombstonedAt: new Date(NOW.getTime() - 100 * DAY) } }); // prettier-ignore
      await cleanup.run(NOW);
      expect(await prisma.highlight.count({ where: { userId } })).toBe(0);
      const purge = await prisma.syncPurge.findUniqueOrThrow({ where: { userId } });
      expect(purge.purgedRev).toBeGreaterThanOrEqual(deleted.rev);

      // B's cursor is below the purge: resync, nothing else.
      expect(await pullPage(phoneB, stale)).toEqual({ changes: [], rev: '0', hasMore: true, resync: true });
      // Without `full=1`, a later page of a pull from 0 is below the purge too, so it would be
      // told to resync: the phone marks those pages.
      const first = await pullPage(phoneB, '0', 1);
      expect(first.hasMore).toBe(true);
      expect(BigInt(first.rev)).toBeLessThan(purge.purgedRev);
      expect((await pullPage(phoneB, first.rev, 1)).resync).toBe(true);
      // From 0 with full=1 on the later pages: never a resync. The last cursor is past the purge.
      const full = { changes: [...first.changes], rev: first.rev };
      for (let more = true; more; ) {
        const page = dataOf<PullResult>(await pull(phoneB, { since: full.rev, limit: 1, full: 1 }).expect(200));
        expect(page.resync).toBeUndefined();
        full.changes.push(...page.changes);
        full.rev = page.rev;
        more = page.hasMore;
      }
      expect(fold(full.changes).has('highlight:JHN.11.35')).toBe(false);
      expect(fold(full.changes).has('bookmark:JHN.11.35')).toBe(true);
      expect(BigInt(full.rev)).toBeGreaterThanOrEqual(purge.purgedRev);
      const after = await pullPage(phoneB, full.rev);
      expect(after.resync).toBeUndefined();
      expect(after.changes).toEqual([]);
      // A phone already past the purge (A pulled after the delete) is never asked.
      const { rev: fresh } = await pullAll(phoneA);
      expect((await pullPage(phoneA, fresh)).resync).toBeUndefined();
      // Another user is unaffected by this user's purge.
      const other = await newUser();
      await pushOk(other.phoneA, [up('milestone', { days: 7 })]);
      const { rev: otherRev } = await pullAll(other.phoneA);
      expect((await pullPage(other.phoneA, '1')).resync).toBeUndefined();
      expect((await pullPage(other.phoneA, otherRev)).resync).toBeUndefined();
    }); // prettier-ignore

    it('two runs at once: one runs, the other is skipped; the lock is released after', async () => {
      const { userId } = await newUser();
      const old = new Date(NOW.getTime() - 100 * DAY);
      await prisma.bookmark.create({ data: { id: randomUUID(), userId, ...verse('GEN', 2, 2), createdAt: old, deletedAt: old, tombstonedAt: old } });
      let second: unknown;
      const real = (sql: string, ...args: unknown[]): Promise<number> =>
        prisma.$executeRawUnsafe(sql, ...args);
      jest.spyOn(prisma, '$executeRawUnsafe').mockImplementationOnce(((sql: string, ...args: unknown[]) =>
        cleanup.run(NOW).then((r) => {
          second = r; // started while the first held the lock
          return real(sql, ...args);
        })) as never);
      const first = await cleanup.run(NOW);
      expect(second).toEqual({ skipped: 'locked' });
      expect(first).toHaveProperty('tombstones');
      expect(await prisma.bookmark.count({ where: { userId } })).toBe(0);
      expect(await redis.client.get(CLEANUP_LOCK_KEY)).toBeNull();
    }); // prettier-ignore

    it('more than 1,000 tombstones across tables and users all go; live rows and recent tombstones stay', async () => {
      const a = await newUser();
      const b = await newUser();
      const old = new Date(NOW.getTime() - 91 * DAY);
      const recent = new Date(NOW.getTime() - 89 * DAY);
      const rows = (userId: string, n: number, deletedAt: Date | null, book: string) =>
        Array.from({ length: n }, (_, i) => ({ id: randomUUID(), userId, book, chapter: 1 + Math.floor(i / 150), verse: 1 + (i % 150), color: 'TINT_GREEN' as const, createdAt: old, updatedAt: old, deletedAt, tombstonedAt: deletedAt }));
      await prisma.highlight.createMany({ data: [...rows(a.userId, 1300, old, 'PSA'), ...rows(b.userId, 900, old, 'PSA'), ...rows(a.userId, 10, recent, 'ISA'), ...rows(b.userId, 10, null, 'ISA')] });
      const result = await cleanup.run(NOW);
      expect(result).toHaveProperty('tombstones');
      expect(await prisma.highlight.count({ where: { userId: { in: [a.userId, b.userId] } } })).toBe(20);
    }); // prettier-ignore

    it('expired email tokens go; one expiring exactly now or later stays', async () => {
      const { userId } = await newUser();
      const token = (expiresAt: Date) => ({ userId, type: 'VERIFY_EMAIL' as const, tokenHash: randomUUID(), expiresAt });
      const now0 = new Date();
      await prisma.emailToken.createMany({
        data: [token(new Date(now0.getTime() - 1)), token(new Date(now0.getTime() - DAY)), token(now0), token(new Date(now0.getTime() + 3600_000))],
      });
      await cleanup.run(now0);
      const left = await prisma.emailToken.findMany({ where: { userId } });
      expect(left.map((t) => t.expiresAt.getTime()).sort()).toEqual([now0.getTime(), now0.getTime() + 3600_000]);
    }); // prettier-ignore
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('logs', () => {
    it('bad JSON carrying private text is a 400 and is not logged', async () => {
      const { phoneA } = await newUser();
      const text = secret('P3BrokenJsonSecret about my debts');
      const res = await http().post('/v1/sync/push').set('Authorization', `Bearer ${phoneA}`)
        .set('Content-Type', 'application/json').send(`{"changes":[{"type":"prayerPoint","data":{"text":"${text}"`);
      expectError(res, 400, 'BAD_REQUEST');
      expect(JSON.stringify(res.body)).not.toContain('P3BrokenJson');
    }); // prettier-ignore

    it('nothing private pushed anywhere in this file (including failed and refused pushes) reached a log line', () => {
      const all = logLines.join('\n');
      expect(all).toContain('/v1/sync/push');
      expect(SECRETS.length).toBeGreaterThan(10);
      for (const text of SECRETS) {
        expect(all).not.toContain(text);
        expect(all).not.toContain(text.slice(0, 16));
      }
    });
  });
});
