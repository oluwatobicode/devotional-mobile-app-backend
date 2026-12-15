import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { CleanupProcessor } from '../src/jobs/cleanup.job';
import {
  CLEANUP_JOB,
  CLEANUP_SCHEDULE,
  CLEANUP_SCHEDULER_ID,
} from '../src/jobs/cleanup.queue';
import {
  CLEANUP_BATCH_SIZE,
  CLEANUP_LOCK_KEY,
  CleanupService,
  TOMBSTONE_TABLES,
  type CleanupResult,
  INVITE_MAX_AGE_DAYS,
} from '../src/jobs/cleanup.service';
import { INVITE_REUSE_AFTER_MS } from '../src/modules/circles/invite-code';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisModule } from '../src/redis/redis.module';
import { RedisService } from '../src/redis/redis.service';

/**
 * Block 3.3: synced tables. Real database and Redis.
 *
 * - Every Prisma model with a `rev` column (read from Prisma's runtime data
 *   model, checked against information_schema) must have the `set_sync_rev`
 *   trigger and an index starting with userId that includes rev. A new
 *   synced table without them fails here.
 * - The trigger bumps `rev` on insert, update and soft delete, from one
 *   sequence shared by every table.
 * - The cleanup job removes only tombstones stored (tombstonedAt, server
 *   time) more than 90 days ago, records the highest purged rev per user,
 *   and removes expired email tokens.
 */

jest.setTimeout(60_000);

const RUN = `e2e-sync-${Date.now()}`;
const DAY = 24 * 3600 * 1000;

interface RuntimeModel {
  fields: { name: string; kind: string; type: string }[];
  dbName: string | null;
}

describe('Synced tables (e2e)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let redis: RedisService;
  let cleanup: CleanupService;
  const userIds: string[] = [];
  const sermonId = `${RUN}-sermon`;

  /** Synced tables (table name → model name), from Prisma's runtime data model. */
  let synced: Map<string, string>;
  let models: Record<string, RuntimeModel>;

  const newUser = async (): Promise<string> => {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        email: `${id}@${RUN}.test`,
        name: 'Sync Tester',
        dekWrapped: Buffer.from('not-a-real-key'),
      },
    });
    userIds.push(id);
    return id;
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    moduleRef = await Test.createTestingModule({
      imports: [PrismaModule, RedisModule],
      providers: [CleanupService],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    redis = moduleRef.get(RedisService);
    cleanup = moduleRef.get(CleanupService);

    models = (
      prisma as unknown as {
        _runtimeDataModel: { models: Record<string, RuntimeModel> };
      }
    )._runtimeDataModel.models;
    synced = new Map(
      Object.entries(models)
        .filter(([, m]) =>
          m.fields.some((f) => f.name === 'rev' && f.kind === 'scalar'),
        )
        .map(([name, m]) => [m.dbName ?? name, name]),
    );

    await prisma.sermon.create({
      data: {
        id: sermonId,
        rawTitle: 'Sync test',
        title: 'Sync test',
        durationSec: 60,
        publishedAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.sermon.deleteMany({ where: { id: sermonId } });
    }
    await redis?.client.del(CLEANUP_LOCK_KEY);
    await moduleRef?.close();
    jest.restoreAllMocks();
  });

  describe('trigger and index coverage', () => {
    it('finds the synced tables, and they match the rev columns in Postgres', async () => {
      // Guards the discovery itself: if Prisma's runtime data model moved,
      // an empty list would make every check below pass vacuously.
      expect(synced.size).toBeGreaterThanOrEqual(14);

      const rows = await prisma.$queryRaw<{ table: string }[]>`
        SELECT table_name AS "table" FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'rev'`;
      expect(rows.map((r) => r.table).sort()).toEqual(
        [...synced.keys()].sort(),
      );
    });

    it('every synced table has the set_sync_rev trigger (BEFORE INSERT OR UPDATE, per row, enabled)', async () => {
      const rows = await prisma.$queryRaw<
        { table: string; tgtype: number; enabled: string }[]
      >`
        SELECT c.relname AS "table", t.tgtype::int AS tgtype, t.tgenabled::text AS enabled
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE p.proname = 'set_sync_rev' AND NOT t.tgisinternal
          AND n.nspname = current_schema()`;

      // tgtype bits: 1 row, 2 before, 4 insert, 16 update.
      const good = new Set(
        rows
          .filter((r) => (r.tgtype & 23) === 23 && r.enabled !== 'D')
          .map((r) => r.table),
      );
      const missing = [...synced.keys()].filter((t) => !good.has(t));
      expect(missing).toEqual([]);

      // And no trigger on a table without `rev` (it would fail every write).
      const stray = rows.map((r) => r.table).filter((t) => !synced.has(t));
      expect(stray).toEqual([]);
    });

    it('every synced table can be pulled by user in rev order (index on userId, …rev…)', async () => {
      const rows = await prisma.$queryRaw<
        { table: string; columns: string[]; primary: boolean }[]
      >`
        SELECT t.relname AS "table", x.indisprimary AS "primary",
               array_agg(a.attname::text ORDER BY k.ord) AS columns
        FROM pg_index x
        JOIN pg_class t ON t.oid = x.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE n.nspname = current_schema()
        GROUP BY t.relname, x.indexrelid, x.indisprimary`;

      const gaps = [...synced.keys()].filter((table) => {
        const indexes = rows.filter((r) => r.table === table);
        const userRev = indexes.some(
          (r) => r.columns[0] === 'userId' && r.columns.includes('rev'),
        );
        // One row per user (Preferences, BiblePosition): the primary key
        // finds it directly, so a (userId, rev) index would add nothing.
        const onePerUser = indexes.some(
          (r) =>
            r.primary && r.columns.length === 1 && r.columns[0] === 'userId',
        );
        return !userRev && !onePerUser;
      });
      expect(gaps).toEqual([]);
    });

    it('the cleanup covers every synced table with deletedAt, by its primary key', async () => {
      const withDeletedAt = Object.entries(models)
        .filter(([name, m]) => {
          const table = m.dbName ?? name;
          return (
            synced.has(table) && m.fields.some((f) => f.name === 'deletedAt')
          );
        })
        .map(([name, m]) => m.dbName ?? name)
        .sort();
      expect(Object.keys(TOMBSTONE_TABLES).sort()).toEqual(withDeletedAt);

      for (const [table, keys] of Object.entries(TOMBSTONE_TABLES)) {
        const [pk] = await prisma.$queryRaw<{ columns: string[] }[]>`
          SELECT array_agg(a.attname::text ORDER BY k.ord) AS columns
          FROM pg_index x
          JOIN pg_class t ON t.oid = x.indrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
          WHERE x.indisprimary AND t.relname = ${table}
            AND n.nspname = current_schema()
          GROUP BY x.indexrelid`;
        expect({ table, keys: [...keys] }).toEqual({ table, keys: pk.columns });
      }
    });
    it('every tombstone table has the set_tombstoned_at trigger and a partial index on tombstonedAt', async () => {
      const tables = Object.keys(TOMBSTONE_TABLES);
      const triggers = await prisma.$queryRaw<{ table: string }[]>`
        SELECT c.relname AS "table"
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE p.proname = 'set_tombstoned_at' AND NOT t.tgisinternal
          AND t.tgenabled <> 'D' AND n.nspname = current_schema()`;
      expect(triggers.map((r) => r.table).sort()).toEqual([...tables].sort());

      const indexes = await prisma.$queryRaw<{ table: string }[]>`
        SELECT tablename AS "table" FROM pg_indexes
        WHERE schemaname = current_schema()
          AND indexdef LIKE '%("tombstonedAt")%'
          AND indexdef LIKE '%WHERE ("tombstonedAt" IS NOT NULL)%'`;
      expect(indexes.map((r) => r.table).sort()).toEqual([...tables].sort());
    });
  });

  describe('rev', () => {
    it('insert and update bump rev, increasing across tables', async () => {
      const userId = await newUser();
      const now = new Date();

      const h = await prisma.highlight.create({
        data: {
          id: randomUUID(),
          userId,
          book: 'JHN',
          chapter: 3,
          verse: 16,
          color: 'TINT_GREEN',
          createdAt: now,
          updatedAt: now,
        },
      });
      const d = await prisma.dayTrack.create({
        data: {
          id: randomUUID(),
          userId,
          localDate: new Date('2026-12-12'),
          track: 'BIBLE',
          doneAt: now,
        },
      });
      const p = await prisma.biblePosition.create({
        data: { userId, book: 'JHN', chapter: 3, updatedAt: now },
      });
      const h2 = await prisma.highlight.update({
        where: { id: h.id },
        data: { color: 'TINT_PRAYER', updatedAt: new Date() },
      });
      const p2 = await prisma.biblePosition.update({
        where: { userId },
        data: { chapter: 4, updatedAt: new Date() },
      });

      // The column default is 0; the trigger always sets a real number.
      expect(h.rev).toBeGreaterThan(0n);
      const order = [h.rev, d.rev, p.rev, h2.rev, p2.rev];
      for (let i = 1; i < order.length; i++) {
        expect(order[i]).toBeGreaterThan(order[i - 1]);
      }

      // A rev sent by a client is ignored: the trigger overwrites it.
      const forced = await prisma.highlight.update({
        where: { id: h.id },
        data: { rev: 1n, updatedAt: new Date() },
      });
      expect(forced.rev).toBeGreaterThan(p2.rev);

      // updateMany bumps too (the trigger is per row, not per statement).
      await prisma.dayTrack.updateMany({
        where: { userId },
        data: { doneAt: new Date() },
      });
      const d2 = await prisma.dayTrack.findUniqueOrThrow({
        where: { id: d.id },
      });
      expect(d2.rev).toBeGreaterThan(forced.rev);
    });

    it('a soft delete (setting deletedAt) bumps rev', async () => {
      const userId = await newUser();
      const b = await prisma.bookmark.create({
        data: {
          id: randomUUID(),
          userId,
          book: 'PSA',
          chapter: 23,
          verse: 1,
          createdAt: new Date(),
        },
      });
      const deleted = await prisma.bookmark.update({
        where: { id: b.id },
        data: { deletedAt: new Date() },
      });
      expect(deleted.rev).toBeGreaterThan(b.rev);
      // The trigger stamps the server's time on a tombstone written without one.
      expect(deleted.tombstonedAt).toBeInstanceOf(Date);
      const revived = await prisma.bookmark.update({
        where: { id: b.id },
        data: { deletedAt: null },
      });
      expect(revived.tombstonedAt).toBeNull();
    });
  });

  describe('cleanup job', () => {
    const now = new Date();
    const old = new Date(now.getTime() - 91 * DAY);
    const recent = new Date(now.getTime() - 89 * DAY);

    it('removes only tombstones older than 90 days and expired email tokens', async () => {
      const userId = await newUser();
      const verse = { book: 'ROM', chapter: 8 };
      const ids = {
        hOld: randomUUID(),
        hRecent: randomUUID(),
        hLive: randomUUID(),
        bOld: randomUUID(),
        bLive: randomUUID(),
        pOld: randomUUID(),
        pRecent: randomUUID(),
        pLiveOld: randomUUID(),
      };
      const highlight = (id: string, verseNo: number, deletedAt: Date | null) =>
        prisma.highlight.create({
          data: {
            id,
            userId,
            ...verse,
            verse: verseNo,
            color: 'TINT_BIBLE',
            createdAt: old,
            updatedAt: old,
            deletedAt,
            tombstonedAt: deletedAt,
          },
        });
      await highlight(ids.hOld, 1, old);
      await highlight(ids.hRecent, 2, recent);
      await highlight(ids.hLive, 3, null);
      await prisma.bookmark.createMany({
        data: [
          {
            id: ids.bOld,
            userId,
            ...verse,
            verse: 4,
            createdAt: old,
            deletedAt: old,
            tombstonedAt: old,
          },
          { id: ids.bLive, userId, ...verse, verse: 5, createdAt: old },
        ],
      });
      const point = (id: string, deletedAt: Date | null) => ({
        id,
        userId,
        textEnc: Buffer.from('sealed'),
        createdAt: old,
        updatedAt: old,
        deletedAt,
        tombstonedAt: deletedAt,
      });
      await prisma.prayerPoint.createMany({
        data: [
          point(ids.pOld, old),
          point(ids.pRecent, recent),
          // Created long ago but never deleted: stays.
          point(ids.pLiveOld, null),
        ],
      });
      await prisma.prayerPointVerse.create({
        data: {
          userId,
          pointId: ids.pOld,
          book: 'PHP',
          chapter: 4,
          verse: 6,
          suggested: true,
        },
      });
      // SermonNote has a composite key: one old tombstone, one live note.
      const otherUser = await newUser();
      await prisma.sermonNote.createMany({
        data: [
          {
            userId,
            sermonId,
            updatedAt: old,
            deletedAt: old,
            tombstonedAt: old,
          },
          { userId: otherUser, sermonId, updatedAt: old },
        ],
      });

      const tokens = {
        expired: randomUUID(),
        expiredUsed: randomUUID(),
        valid: randomUUID(),
      };
      await prisma.emailToken.createMany({
        data: [
          {
            id: tokens.expired,
            userId,
            type: 'VERIFY_EMAIL',
            tokenHash: `${RUN}-expired`,
            expiresAt: new Date(now.getTime() - 60_000),
          },
          {
            id: tokens.expiredUsed,
            userId,
            type: 'RESET_PASSWORD',
            tokenHash: `${RUN}-expired-used`,
            expiresAt: new Date(now.getTime() - DAY),
            usedAt: new Date(now.getTime() - 2 * DAY),
          },
          {
            id: tokens.valid,
            userId,
            type: 'RESET_PASSWORD',
            tokenHash: `${RUN}-valid`,
            expiresAt: new Date(now.getTime() + 3600_000),
          },
        ],
      });

      const processor = new CleanupProcessor({} as Queue, cleanup);
      const result = await processor.process({
        name: CLEANUP_JOB.DAILY,
      } as Job);

      expect(result).toMatchObject({
        tombstones: {
          Highlight: expect.any(Number) as number,
          Bookmark: expect.any(Number) as number,
          PrayerPoint: expect.any(Number) as number,
          SermonNote: expect.any(Number) as number,
          PlanProgress: expect.any(Number) as number,
        },
        emailTokens: expect.any(Number) as number,
      });
      const counts = result as Exclude<CleanupResult, { skipped: 'locked' }>;
      expect(counts.tombstones.Highlight).toBeGreaterThanOrEqual(1);
      expect(counts.tombstones.SermonNote).toBeGreaterThanOrEqual(1);
      expect(counts.emailTokens).toBeGreaterThanOrEqual(2);

      const left = async <T extends { id: string }>(rows: Promise<T[]>) =>
        (await rows).map((r) => r.id).sort();
      expect(
        await left(prisma.highlight.findMany({ where: { userId } })),
      ).toEqual([ids.hRecent, ids.hLive].sort());
      expect(
        await left(prisma.bookmark.findMany({ where: { userId } })),
      ).toEqual([ids.bLive]);
      expect(
        await left(prisma.prayerPoint.findMany({ where: { userId } })),
      ).toEqual([ids.pRecent, ids.pLiveOld].sort());
      expect(
        await prisma.prayerPointVerse.count({ where: { pointId: ids.pOld } }),
      ).toBe(0);
      expect(
        (await prisma.sermonNote.findMany({ where: { sermonId } })).map(
          (n) => n.userId,
        ),
      ).toEqual([otherUser]);
      expect(
        await left(prisma.emailToken.findMany({ where: { userId } })),
      ).toEqual([tokens.valid]);
    });

    it('counts the 90 days from tombstonedAt (server time), not deletedAt (phone time), and records the purged rev', async () => {
      const userId = await newUser();
      const row = (verse: number, deletedAt: Date, tombstonedAt: Date) => ({
        id: randomUUID(),
        userId,
        book: 'LEV',
        chapter: 1,
        verse,
        createdAt: old,
        deletedAt,
        tombstonedAt,
      });
      // Deleted "long ago" by the phone's clock, but stored yesterday: stays.
      const phoneOld = row(1, old, new Date(now.getTime() - DAY));
      // Stored 91 days ago: goes.
      const serverOld = row(2, recent, old);
      await prisma.bookmark.createMany({ data: [phoneOld, serverOld] });
      const purgedRev = (
        await prisma.bookmark.findUniqueOrThrow({ where: { id: serverOld.id } })
      ).rev;
      await cleanup.run(now);
      const left = await prisma.bookmark.findMany({ where: { userId } });
      expect(left.map((b) => b.id)).toEqual([phoneOld.id]);
      expect(
        await prisma.syncPurge.findUniqueOrThrow({ where: { userId } }),
      ).toMatchObject({ purgedRev, purgedAt: now });
    });

    it('purges plan progress tombstones (leaving a plan, 4.0a) and keeps live progress', async () => {
      const userId = await newUser();
      const planId = `${RUN}-plan`;
      await prisma.readingPlan.create({
        data: {
          id: planId,
          title: 'Cleanup plan',
          icon: 'book',
          color: 'track-bible',
          tone: 'blue',
          summary: '',
          description: '',
          minutes: 5,
          days: [],
          hidden: true,
        },
      });
      const otherUser = await newUser();
      try {
        await prisma.planProgress.createMany({
          data: [
            {
              userId,
              planId,
              startedAt: old,
              updatedAt: old,
              deletedAt: old,
              tombstonedAt: old,
            },
            { userId: otherUser, planId, startedAt: old, updatedAt: old },
          ],
        });
        const purgedRev = (
          await prisma.planProgress.findUniqueOrThrow({
            where: { userId_planId: { userId, planId } },
          })
        ).rev;
        const result = await cleanup.run(now);
        const counts = result as Exclude<CleanupResult, { skipped: 'locked' }>;
        expect(counts.tombstones.PlanProgress).toBeGreaterThanOrEqual(1);
        expect(
          (await prisma.planProgress.findMany({ where: { planId } })).map(
            (r) => r.userId,
          ),
        ).toEqual([otherUser]);
        expect(
          await prisma.syncPurge.findUniqueOrThrow({ where: { userId } }),
        ).toMatchObject({ purgedRev });
      } finally {
        await prisma.planProgress.deleteMany({ where: { planId } });
        await prisma.readingPlan.delete({ where: { id: planId } });
      }
    });

    it('works in batches: more tombstones than one batch are all removed', async () => {
      const userId = await newUser();
      const n = CLEANUP_BATCH_SIZE + 5;
      await prisma.bookmark.createMany({
        data: Array.from({ length: n }, (_, i) => ({
          id: `${RUN}-bm-${i}`,
          userId,
          book: 'GEN',
          chapter: 1 + Math.floor(i / 100),
          verse: 1 + (i % 100),
          createdAt: old,
          deletedAt: old,
          tombstonedAt: old,
        })),
      });
      const result = await cleanup.run(now);
      // At least n: other users' old tombstones go in the same run.
      const counts = result as Exclude<CleanupResult, { skipped: 'locked' }>;
      expect(counts.tombstones.Bookmark).toBeGreaterThanOrEqual(n);
      expect(await prisma.bookmark.count({ where: { userId } })).toBe(0);
    });

    it('cuts off at exactly 90 days (no time zone drift)', async () => {
      const userId = await newUser();
      const at = (ms: number, verse: number) => ({
        id: randomUUID(),
        userId,
        book: 'EXO',
        chapter: 1,
        verse,
        createdAt: old,
        deletedAt: new Date(now.getTime() - 90 * DAY + ms),
        tombstonedAt: new Date(now.getTime() - 90 * DAY + ms),
      });
      const justOld = at(-10 * 60_000, 1);
      const justRecent = at(10 * 60_000, 2);
      await prisma.bookmark.createMany({ data: [justOld, justRecent] });
      await cleanup.run(now);
      const left = await prisma.bookmark.findMany({ where: { userId } });
      expect(left.map((b) => b.id)).toEqual([justRecent.id]);
    });

    it('deletes invite codes dead for over 30 days (expired or revoked) and push rows settled over 30 days ago', async () => {
      // Never sooner than a code may be given out again.
      expect(INVITE_MAX_AGE_DAYS * DAY).toBe(INVITE_REUSE_AFTER_MS);
      const userId = await newUser();
      // One unrevoked code per circle (a partial unique index): the expired one is another's.
      const [circle, other] = await Promise.all(
        [1, 2].map(() =>
          prisma.circle.create({
            data: { name: 'Cleanup circle', type: 'FAMILY', maxMembers: 12 },
          }),
        ),
      );
      const daysAgo = (d: number) => new Date(now.getTime() - d * DAY);
      const code = (n: number) => `${RUN}-INV-${n}`;
      await prisma.circleInvite.createMany({
        data: [
          // expired 31 days ago: gone
          { code: code(1), circleId: other.id, expiresAt: daysAgo(31), revokedAt: null },
          // revoked long ago, its 7 days ended 31 days ago: gone
          { code: code(2), circleId: circle.id, expiresAt: daysAgo(31), revokedAt: daysAgo(35) },
          // expired 29 days ago: kept (its code isn't free yet)
          { code: code(3), circleId: circle.id, expiresAt: daysAgo(29), revokedAt: daysAgo(30) },
          // live: kept
          { code: code(4), circleId: circle.id, expiresAt: daysAgo(-6), revokedAt: null },
        ],
      }); // prettier-ignore

      const push = (settledAt: Date | null) => ({
        userId,
        kind: 'nudge',
        channelId: 'circles',
        payload: {},
        status: settledAt ? ('SENT' as const) : ('PENDING' as const),
        settledAt,
      });
      const [oldPush, recentPush, waiting] = [
        push(daysAgo(31)),
        push(daysAgo(29)),
        push(null),
      ];
      const rows = await Promise.all(
        [oldPush, recentPush, waiting].map((data) =>
          prisma.pushOutbox.create({ data, select: { id: true } }),
        ),
      );

      const result = (await cleanup.run(now)) as Exclude<
        CleanupResult,
        { skipped: string }
      >;
      // Other files' rows may share the database: at least ours.
      expect(result.invites).toBeGreaterThanOrEqual(2);
      expect(result.pushOutbox).toBeGreaterThanOrEqual(1);
      const left = await prisma.circleInvite.findMany({
        where: { circleId: { in: [circle.id, other.id] } },
        orderBy: { code: 'asc' },
      });
      expect(left.map((i) => i.code)).toEqual([code(3), code(4)]);
      const pushes = await prisma.pushOutbox.findMany({ where: { userId } });
      expect(pushes.map((p) => p.id).sort()).toEqual(
        [rows[1].id, rows[2].id].sort(),
      );
      await prisma.circle.deleteMany({
        where: { id: { in: [circle.id, other.id] } },
      });
    });

    it('skips when another run holds the lock, and leaves its lock alone', async () => {
      const userId = await newUser();
      await prisma.bookmark.create({
        data: {
          id: randomUUID(),
          userId,
          book: 'GEN',
          chapter: 1,
          verse: 1,
          createdAt: old,
          deletedAt: old,
          tombstonedAt: old,
        },
      });
      await redis.client.set(CLEANUP_LOCK_KEY, 'other-worker', 'PX', 60_000);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await expect(cleanup.run(now)).resolves.toEqual({ skipped: 'locked' });
      expect(await prisma.bookmark.count({ where: { userId } })).toBe(1);
      expect(await redis.client.get(CLEANUP_LOCK_KEY)).toBe('other-worker');

      await redis.client.del(CLEANUP_LOCK_KEY);
      await expect(cleanup.run(now)).resolves.toHaveProperty('tombstones');
      expect(await prisma.bookmark.count({ where: { userId } })).toBe(0);
      expect(await redis.client.get(CLEANUP_LOCK_KEY)).toBeNull();
    });

    it('schedules one daily job at a quiet hour in Lagos, under a fixed id', async () => {
      const upsertJobScheduler = jest.fn().mockResolvedValue(undefined);
      const processor = new CleanupProcessor(
        { upsertJobScheduler } as unknown as Queue,
        cleanup,
      );
      await processor.onApplicationBootstrap();
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        CLEANUP_SCHEDULER_ID,
        { pattern: '30 3 * * *', tz: 'Africa/Lagos' },
        { name: CLEANUP_JOB.DAILY },
      );
      expect(CLEANUP_SCHEDULE.tz).toBe('Africa/Lagos');
    });
  });
});
