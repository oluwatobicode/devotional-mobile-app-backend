import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Writable } from 'node:stream';
import type { Options as PinoHttpOptions } from 'pino-http';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DecryptionError } from '../src/common/crypto/aes-gcm';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { localDateFromDb } from '../src/common/utils/dates';
import { loggerConfig } from '../src/config/logger.config';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SYNC_CLOCK } from '../src/modules/sync/sync.clock';
import type {
  PullChange,
  PullResult,
  PushResult,
} from '../src/types/sync.types';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

/**
 * Block 3.4b: the private sync types (`prayerPoint`, `prayerSession`, `sermonNote`) against the
 * real database and Redis. Text is encrypted with the user's key; a finished session ticks
 * Prayer. The sync clock is pinned to 2026-12-13 11:00 in Lagos.
 *
 * Request logging is switched on for this file (every level, into memory), so the last test
 * can check that no text pushed or pulled anywhere in the file ever reached a log line.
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

const DOMAIN = '@sync-private-e2e.test';
const RUN = `e2e-sync-private-${Date.now()}`;
const NOW = new Date('2026-12-13T10:00:00.000Z');
const SERMON_ID = `${RUN}-sermon`.slice(0, 60);

/** Every distinctive text this file pushes; none may ever appear in a log or a raw row. */
const SECRETS: string[] = [];
const secret = (text: string) => {
  SECRETS.push(text);
  return text;
};

type Change = { type: string; op: string; data: Record<string, unknown> };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const T = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000).toISOString();
let ids = 0;
const newId = (what: string) => `${RUN}-${what}-${++ids}`.slice(0, 64);

const point = (id: string, data: Record<string, unknown> = {}): Change => ({
  type: 'prayerPoint',
  op: 'upsert',
  data: {
    id,
    text: 'Peace in my home',
    verses: [{ ref: 'Isaiah 26:3', suggested: true }],
    updatedAt: T(-30),
    ...data,
  },
});
const deletePoint = (id: string, updatedAt: string): Change => ({
  type: 'prayerPoint',
  op: 'delete',
  data: { id, updatedAt },
});
const session = (id: string, data: Record<string, unknown> = {}): Change => ({
  type: 'prayerSession',
  op: 'upsert',
  data: {
    id,
    date: '2026-12-13',
    minutes: 15,
    points: 1,
    note: '',
    finishedAt: T(-5),
    ...data,
  },
});
const note = (data: Record<string, unknown> = {}): Change => ({
  type: 'sermonNote',
  op: 'upsert',
  data: {
    sermonId: SERMON_ID,
    stoodOut: '',
    verses: [],
    action: '',
    updatedAt: T(-30),
    ...data,
  },
});

describe('Sync push and pull: private types (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let crypto: CryptoService;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const pushOk = async (token: string, changes: unknown) => {
    const res = await http()
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({ changes });
    expect(res.status).toBe(200);
    return dataOf<PushResult>(res);
  };
  async function pullAll(token: string, since = '0') {
    const changes: PullChange[] = [];
    let cursor = since;
    for (;;) {
      const res = await http()
        .get('/v1/sync/pull')
        .query({ since: cursor })
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const page = dataOf<PullResult>(res);
      changes.push(...page.changes);
      cursor = page.rev;
      if (!page.hasMore) return { changes, rev: cursor };
    }
  }
  const ofType = (changes: PullChange[], type: string) =>
    changes.filter((c) => c.type === type);
  /** The last pulled version of each row of a type (what a phone ends up with). */
  const latest = (changes: PullChange[], type: string, key = 'id') => {
    const out = new Map<string, PullChange>();
    for (const c of ofType(changes, type)) out.set(String(c.data[key]), c);
    return out;
  };
  const strip = (c: PullChange | undefined) =>
    c && { type: c.type, op: c.op, data: c.data };

  async function newUser() {
    const user = await prisma.user.create({
      data: newUserData(crypto, {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name: 'Private Phone',
        passwordHash: null,
      }),
    });
    const auth = app.get(AuthService);
    const a = await auth.startSession(user, {});
    const b = await auth.startSession(user, {});
    return { userId: user.id, phoneA: a.accessToken, phoneB: b.accessToken };
  }

  /** Every stored value of the user's rows in `table`, as bytes, for a substring search. */
  async function rawRows(table: string, userId: string): Promise<Buffer[]> {
    const where =
      table === 'PrayerPointVerse'
        ? `"pointId" IN (SELECT id FROM "PrayerPoint" WHERE "userId" = $1)`
        : table === 'PrayerSessionPoint'
          ? `"sessionId" IN (SELECT id FROM "PrayerSession" WHERE "userId" = $1)`
          : `"userId" = $1`;
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT * FROM "${table}" WHERE ${where}`,
      userId,
    );
    return rows.flatMap((row) =>
      Object.values(row).map((v) =>
        v instanceof Uint8Array
          ? Buffer.from(v)
          : Buffer.from(
              JSON.stringify(v, (_k, x: unknown) =>
                typeof x === 'bigint' ? x.toString() : x,
              ) ?? '',
            ),
      ),
    );
  }
  const PRIVATE_TABLES = [
    'PrayerPoint',
    'PrayerPointVerse',
    'PrayerSession',
    'PrayerSessionPoint',
    'SermonNote',
  ];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SYNC_CLOCK)
      .useValue(() => NOW)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    crypto = app.get(CryptoService);
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await prisma.sermon.create({
      data: {
        id: SERMON_ID,
        rawTitle: 'Faith | Part 1',
        title: 'Faith',
        durationSec: 3600,
        publishedAt: NOW,
      },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
      await prisma.sermon.deleteMany({ where: { id: SERMON_ID } });
    }
    await app?.get(RedisService).client.flushdb();
    await app?.close();
  });

  describe('encryption', () => {
    it('the database holds only ciphertext; pull gives the owner the plain text back', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const pointId = newId('p');
      const sessionId = newId('s');
      const text = secret('Healing for Aunty Bisi’s kidneys');
      const testimony = secret('The surgeon said the scan was clear');
      const godSaid = secret('Be still and know that I am God, Tunde');
      const stoodOut = secret('Faith grows when I hear the word daily');
      const typedVerse = secret('my own verse note about Kemi');
      const action = secret('Phone Kemi about the rent money');

      const result = await pushOk(phoneA, [
        point(pointId, {
          text,
          testimony,
          answeredAt: T(-10),
          createdAt: T(-600),
          verses: [
            { ref: 'Jeremiah 30:17', suggested: true },
            { ref: 'jas 5:15', suggested: false },
          ],
          updatedAt: T(-10),
        }),
        session(sessionId, { note: godSaid, pointIds: [pointId] }),
        note({ stoodOut, verses: ['Romans 10:17', typedVerse], action }),
      ]);
      expect(result).toMatchObject({ applied: 3, rejected: [] });

      // Raw rows, every column, decoded as bytes: none of the text is there.
      for (const table of PRIVATE_TABLES) {
        const values = await rawRows(table, userId);
        expect(values.length).toBeGreaterThan(0);
        for (const plain of [text, testimony, godSaid, stoodOut, typedVerse, action]) {
          for (const piece of [plain, plain.split(' ').slice(-2).join(' ')]) {
            expect(values.some((v) => v.includes(Buffer.from(piece)))).toBe(false);
          }
        }
      } // prettier-ignore
      const row = await prisma.prayerPoint.findFirstOrThrow({
        where: { id: pointId },
      });
      expect(row.textEnc[0]).toBe(1); // the value format's version byte
      // The themes are worked out from the text and stored as plain tags.
      expect(row.themes).toEqual(['healing', 'family']);

      // The owner's other phone pulls the plain text back, in the app's shapes.
      const { changes } = await pullAll(phoneB);
      expect(strip(latest(changes, 'prayerPoint').get(pointId))).toEqual({
        type: 'prayerPoint',
        op: 'upsert',
        data: {
          id: pointId,
          text,
          verses: [
            { ref: 'Jeremiah 30:17', suggested: true },
            { ref: 'James 5:15', suggested: false },
          ],
          createdAt: T(-600),
          answeredAt: T(-10),
          testimony,
          updatedAt: T(-10),
        },
      });
      expect(strip(latest(changes, 'prayerSession').get(sessionId))).toEqual({
        type: 'prayerSession',
        op: 'upsert',
        data: {
          id: sessionId,
          date: '2026-12-13',
          minutes: 15,
          points: 1,
          note: godSaid,
          pointIds: [pointId],
          startedAt: T(-20),
          finishedAt: T(-5),
        },
      });
      expect(
        strip(latest(changes, 'sermonNote', 'sermonId').get(SERMON_ID)),
      ).toEqual({
        type: 'sermonNote',
        op: 'upsert',
        data: {
          sermonId: SERMON_ID,
          stoodOut,
          verses: ['Romans 10:17', typedVerse],
          action,
          updatedAt: T(-30),
        },
      });
    });

    it('another user never sees it, and one user’s key can’t read another’s rows', async () => {
      const alice = await newUser();
      const bob = await newUser();
      const aliceText = secret('Alice prays about her quiet court case');
      const bobText = secret('Bob prays about his brother in Abuja');
      const aliceId = newId('p');
      const bobId = newId('p');
      await pushOk(alice.phoneA, [point(aliceId, { text: aliceText })]);
      await pushOk(bob.phoneA, [point(bobId, { text: bobText })]);

      const bobsPull = await pullAll(bob.phoneB);
      expect(JSON.stringify(bobsPull.changes)).not.toContain(aliceText);
      expect([...latest(bobsPull.changes, 'prayerPoint').keys()]).toEqual([
        bobId,
      ]);

      // Bob pushing Alice's point id (or a session listing it) changes nothing of hers: ids are
      // per user, so it is Bob's own point with the same id.
      const res = await pushOk(bob.phoneA, [
        point(aliceId, { text: 'taken over', updatedAt: T(0) }),
        deletePoint(aliceId, T(0)),
        session(newId('s'), { pointIds: [aliceId] }),
      ]);
      expect(res.rejected).toEqual([]);
      const alices = await prisma.prayerPoint.findUniqueOrThrow({
        where: { userId_id: { userId: alice.userId, id: aliceId } },
        include: { sessions: true },
      });
      expect(alices).toMatchObject({ userId: alice.userId, deletedAt: null });
      expect(alices.sessions).toEqual([]);
      expect(
        await crypto.decryptFor(
          alice.userId,
          alices.textEnc,
          'prayerPoint.text',
        ),
      ).toBe(aliceText);

      // Alice's key can't open Bob's row, nor Bob's hers.
      const bobs = await prisma.prayerPoint.findUniqueOrThrow({
        where: { userId_id: { userId: bob.userId, id: bobId } },
      });
      await expect(
        crypto.decryptFor(alice.userId, bobs.textEnc, 'prayerPoint.text'),
      ).rejects.toBeInstanceOf(DecryptionError);
      await expect(
        crypto.decryptFor(bob.userId, alices.textEnc, 'prayerPoint.text'),
      ).rejects.toBeInstanceOf(DecryptionError);
    });

    it('a row that can’t be decrypted is left out of the pull; the rest still comes', async () => {
      const { phoneA } = await newUser();
      const good = newId('p');
      const bad = newId('p');
      await pushOk(phoneA, [
        point(good),
        point(bad, { text: secret('Tampered row about my landlord') }),
        note({ stoodOut: 'kept' }),
      ]);
      // Another user's ciphertext in this row (as if the column were tampered with).
      const other = await newUser();
      await prisma.prayerPoint.updateMany({
        where: { id: bad },
        data: {
          textEnc: await crypto.encryptFor(
            other.userId,
            'x',
            'prayerPoint.text',
          ),
        },
      });

      const { changes, rev } = await pullAll(phoneA);
      expect([...latest(changes, 'prayerPoint').keys()]).toEqual([good]);
      expect(ofType(changes, 'sermonNote')).toHaveLength(1);
      expect(ofType(changes, 'preferences')).toHaveLength(1);
      // The cursor moved past it: the next pull doesn't stall on it.
      const maxRev = await prisma.prayerPoint.findFirstOrThrow({
        where: { id: bad },
        select: { rev: true },
      });
      expect(BigInt(rev)).toBeGreaterThanOrEqual(maxRev.rev);
      expect(
        logLines.some(
          (l) => l.includes(`Left prayerPoint ${bad} out of a pull`) && l.includes('DecryptionError'),
        ),
      ).toBe(true); // prettier-ignore

      // The phone that wrote it edits it again: re-encrypted, it syncs again.
      await pushOk(phoneA, [point(bad, { text: 'Fixed', updatedAt: T(0) })]);
      const after = await pullAll(phoneA, rev);
      expect(latest(after.changes, 'prayerPoint').get(bad)?.data.text).toBe(
        'Fixed',
      );
    });
  });

  describe('themes', () => {
    it('are stored when a point is saved and follow its text', async () => {
      const { phoneA } = await newUser();
      const id = newId('p');
      await pushOk(phoneA, [
        point(id, { text: 'Provision to pay my rent', updatedAt: T(-30) }),
      ]);
      const themes = async () =>
        (await prisma.prayerPoint.findFirstOrThrow({ where: { id } })).themes;
      expect(await themes()).toEqual(['provision']);

      // An older edit changes nothing; a newer one recomputes them.
      await pushOk(phoneA, [
        point(id, { text: 'Courage for my exams', updatedAt: T(-40) }),
      ]);
      expect(await themes()).toEqual(['provision']);
      await pushOk(phoneA, [
        point(id, { text: 'Wisdom for my new job', updatedAt: T(-20) }),
      ]);
      expect(await themes()).toEqual(
        expect.arrayContaining(['work', 'wisdom']),
      );
      expect(await themes()).not.toContain('provision');

      // A deleted point keeps no themes (word of the day can't use it).
      await pushOk(phoneA, [deletePoint(id, T(-10))]);
      expect(await themes()).toEqual([]);
    });
  });

  describe('counting rule 1: a finished session ticks Prayer', () => {
    it('finished ticks (DayTrack and streak); unfinished doesn’t; un-finishing never unticks', async () => {
      const { userId, phoneA, phoneB } = await newUser();
      const prayerDays = () =>
        prisma.dayTrack.findMany({ where: { userId, track: 'PRAYER' } });

      // Bible is done; the session is still going: Prayer isn't ticked.
      const sid = newId('s');
      const first = await pushOk(phoneA, [
        { type: 'dayTrack', op: 'upsert', data: { localDate: '2026-12-13', track: 'bible' } },
        session(sid, { finishedAt: null, minutes: 2 }),
      ]); // prettier-ignore
      expect(first.rejected).toEqual([]);
      expect(await prayerDays()).toEqual([]);
      expect(first.streak).toMatchObject({ current: 0, todayFull: false });

      // "Amen": the finished session ticks today, and the streak in the answer has it.
      const second = await pushOk(phoneB, [session(sid, { minutes: 15 })]);
      const days = await prayerDays();
      expect(days).toHaveLength(1);
      expect(days[0]).toMatchObject({ doneAt: new Date(T(-5)) });
      expect(localDateFromDb(days[0].localDate)).toBe('2026-12-13');
      expect(second.streak).toEqual({
        today: '2026-12-13',
        current: 1,
        todayFull: true,
        graceDaysLeft: 2,
      });
      // The tick syncs to the phones like any other.
      const pulled = ofType((await pullAll(phoneA)).changes, 'dayTrack');
      expect(pulled.map((c) => c.data.track).sort()).toEqual([
        'bible',
        'prayer',
      ]);

      // An older unfinished copy from the other phone: still finished, still ticked.
      const third = await pushOk(phoneA, [
        session(sid, { finishedAt: null, minutes: 2 }),
      ]);
      expect(third.rev).toBe(second.rev);
      expect(await prayerDays()).toHaveLength(1);
      expect(
        await prisma.prayerSession.findFirstOrThrow({ where: { id: sid } }),
      ).toMatchObject({ minutes: 15, finishedAt: new Date(T(-5)) });
    });

    it('the app’s order (session, then its prayer tick) applies both; a prayer tick alone is refused', async () => {
      const { userId, phoneA } = await newUser();
      const prayerTick = (localDate: string) => ({
        type: 'dayTrack',
        op: 'upsert',
        data: { localDate, track: 'prayer' },
      });
      const res = await pushOk(phoneA, [
        session(newId('s'), { date: '2026-12-12', finishedAt: T(-1500) }),
        prayerTick('2026-12-12'),
        prayerTick('2026-12-13'),
        prayerTick('2026-12-01'),
      ]);
      expect(res.applied).toBe(2);
      expect(res.rejected).toEqual([
        expect.objectContaining({
          index: 2,
          id: '2026-12-13:prayer',
          reason: 'PRAYER_NEEDS_SESSION',
          message: 'Prayer is ticked when you finish a prayer session.',
        }),
        expect.objectContaining({ index: 3, reason: 'DATE_TOO_OLD' }),
      ]);
      const days = await prisma.dayTrack.findMany({ where: { userId } });
      expect(days.map((d) => localDateFromDb(d.localDate))).toEqual([
        '2026-12-12',
      ]);
    });

    it('a session from before the window is kept for the journal but ticks nothing', async () => {
      const { userId, phoneA } = await newUser();
      const id = newId('s');
      const res = await pushOk(phoneA, [
        session(id, { date: '2026-12-01', finishedAt: '2026-12-01T07:00:00.000Z' }),
        session(newId('s'), { date: '2026-12-15' }),
      ]); // prettier-ignore
      expect(res.rejected).toEqual([
        expect.objectContaining({ index: 1, reason: 'DATE_IN_FUTURE' }),
      ]);
      expect(await prisma.prayerSession.count({ where: { userId } })).toBe(1);
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(0);
    });
  });

  describe('two phones', () => {
    it('prayer points: both push, both pull, same state; a delete isn’t undone by an older edit', async () => {
      const { phoneA, phoneB } = await newUser();
      const [p1, p2, p3] = [newId('p'), newId('p'), newId('p')];
      await pushOk(phoneA, [
        point(p1, { text: 'Job interview on Friday', updatedAt: T(-30) }),
        point(p2, { text: 'Healing for Grandma', updatedAt: T(-30) }),
        point(p3, { text: 'Travel mercies', updatedAt: T(-30) }),
      ]);
      // Phone B, offline: answers p1 (newer), edits p2 (older than A's delete below),
      // and removes a verse from p3 (newer).
      await pushOk(phoneA, [deletePoint(p2, T(-10))]);
      await pushOk(phoneB, [
        point(p1, {
          text: 'Job interview on Friday',
          answeredAt: T(-5),
          testimony: 'Got the job',
          updatedAt: T(-5),
        }),
        point(p2, { text: 'Healing for Grandma, still', updatedAt: T(-20) }),
        point(p3, { text: 'Travel mercies', verses: [], updatedAt: T(-5) }),
      ]);

      const fromA = await pullAll(phoneA);
      const fromB = await pullAll(phoneB);
      const stateA = latest(fromA.changes, 'prayerPoint');
      const stateB = latest(fromB.changes, 'prayerPoint');
      expect([...stateA.values()].map(strip)).toEqual(
        [...stateB.values()].map(strip),
      );
      expect(stateA.get(p1)?.data).toMatchObject({
        answeredAt: T(-5),
        testimony: 'Got the job',
      });
      expect(strip(stateA.get(p2))).toEqual({
        type: 'prayerPoint',
        op: 'delete',
        data: { id: p2, updatedAt: T(-10) },
      });
      expect(stateA.get(p3)?.data.verses).toEqual([]);

      // A newer edit after the delete brings it back.
      await pushOk(phoneB, [
        point(p2, { text: 'Healing for Grandma', updatedAt: T(0) }),
      ]);
      const again = latest(
        (await pullAll(phoneA, fromA.rev)).changes,
        'prayerPoint',
      );
      expect(again.get(p2)?.op).toBe('upsert');
    });

    it('prayer sessions: the finished copy wins wherever it lands first; both phones agree', async () => {
      const { phoneA, phoneB } = await newUser();
      const p = newId('p');
      const s = newId('s');
      await pushOk(phoneA, [point(p)]);
      await pushOk(phoneB, [
        session(s, { pointIds: [p], note: 'Wait on Him' }),
      ]);
      await pushOk(phoneA, [
        session(s, { finishedAt: null, pointIds: [], note: 'draft' }),
      ]);
      const a = latest((await pullAll(phoneA)).changes, 'prayerSession');
      const b = latest((await pullAll(phoneB)).changes, 'prayerSession');
      expect(strip(a.get(s))).toEqual(strip(b.get(s)));
      expect(a.get(s)?.data).toMatchObject({
        note: 'Wait on Him',
        pointIds: [p],
        finishedAt: T(-5),
      });
    });

    it('sermon notes: latest edit wins; a delete isn’t undone by an older edit', async () => {
      const { phoneA, phoneB } = await newUser();
      await pushOk(phoneA, [
        note({ stoodOut: 'From phone A', updatedAt: T(-30) }),
      ]);
      await pushOk(phoneB, [
        note({ stoodOut: 'From phone B', updatedAt: T(-20) }),
      ]);
      await pushOk(phoneA, [
        note({ stoodOut: 'Older from A', updatedAt: T(-25) }),
      ]);
      let a = latest((await pullAll(phoneA)).changes, 'sermonNote', 'sermonId');
      let b = latest((await pullAll(phoneB)).changes, 'sermonNote', 'sermonId');
      expect(strip(a.get(SERMON_ID))).toEqual(strip(b.get(SERMON_ID)));
      expect(a.get(SERMON_ID)?.data.stoodOut).toBe('From phone B');

      await pushOk(phoneA, [
        {
          type: 'sermonNote',
          op: 'delete',
          data: { sermonId: SERMON_ID, updatedAt: T(-10) },
        },
      ]);
      await pushOk(phoneB, [
        note({ stoodOut: 'Older edit after the delete', updatedAt: T(-15) }),
      ]);
      a = latest((await pullAll(phoneA)).changes, 'sermonNote', 'sermonId');
      b = latest((await pullAll(phoneB)).changes, 'sermonNote', 'sermonId');
      expect(strip(a.get(SERMON_ID))).toEqual({
        type: 'sermonNote',
        op: 'delete',
        data: { sermonId: SERMON_ID, updatedAt: T(-10) },
      });
      expect(strip(b.get(SERMON_ID))).toEqual(strip(a.get(SERMON_ID)));
    });
  });

  describe('pushing the same batch twice changes nothing', () => {
    it('same rev, nothing new to pull, no duplicate rows', async () => {
      const { userId, phoneA } = await newUser();
      const p = newId('p');
      const batch = [
        point(p, {
          verses: [
            { ref: 'Psalm 23:1', suggested: false },
            { ref: 'John 3:16', suggested: true },
          ],
        }),
        session(newId('s'), { pointIds: [p], note: 'Amen' }),
        note({ stoodOut: 'Same', verses: ['Hebrews 11:1'] }),
        deletePoint(newId('p'), T(-1)),
      ];
      const first = await pushOk(phoneA, batch);
      expect(first).toMatchObject({ applied: 4, rejected: [] });
      const pulled = await pullAll(phoneA);
      const second = await pushOk(phoneA, batch);
      expect(second).toMatchObject({
        applied: 4,
        rejected: [],
        rev: first.rev,
      });
      expect((await pullAll(phoneA, pulled.rev)).changes).toEqual([]);
      expect(
        await prisma.prayerPointVerse.count({ where: { pointId: p } }),
      ).toBe(2);
      expect(await prisma.prayerSession.count({ where: { userId } })).toBe(1);
      expect(await prisma.dayTrack.count({ where: { userId } })).toBe(1);
    });
  });

  describe('verses and session points', () => {
    it('a point’s verses are replaced by the winning edit, in the order sent', async () => {
      const { phoneA } = await newUser();
      const p = newId('p');
      await pushOk(phoneA, [
        point(p, {
          verses: [
            { ref: 'Isaiah 26:3', suggested: true },
            { ref: 'Philippians 4:6–7', suggested: false },
          ],
          updatedAt: T(-30),
        }),
      ]);
      await pushOk(phoneA, [
        point(p, {
          verses: [
            { ref: 'Psalm 46:10', suggested: false },
            { ref: 'Isaiah 26:3', suggested: true },
            { ref: '1 pet 5:7', suggested: false },
          ],
          updatedAt: T(-20),
        }),
      ]);
      const verses = await prisma.prayerPointVerse.findMany({
        where: { pointId: p },
        orderBy: { position: 'asc' },
      });
      expect(verses.map((v) => [v.book, v.chapter, v.verse, v.verseEnd])).toEqual([
        ['PSA', 46, 10, null],
        ['ISA', 26, 3, null],
        ['1PE', 5, 7, null],
      ]); // prettier-ignore
      const pulled = latest((await pullAll(phoneA)).changes, 'prayerPoint');
      expect(pulled.get(p)?.data.verses).toEqual([
        { ref: 'Psalm 46:10', suggested: false },
        { ref: 'Isaiah 26:3', suggested: true },
        { ref: '1 Peter 5:7', suggested: false },
      ]);
    });

    it('a session links the user’s points it lists; finishing replaces the list', async () => {
      const { phoneA } = await newUser();
      const [p1, p2] = [newId('p'), newId('p')];
      const s = newId('s');
      await pushOk(phoneA, [point(p1), point(p2)]);
      await pushOk(phoneA, [
        session(s, { finishedAt: null, pointIds: [p1, 'not-pushed-yet'] }),
      ]);
      const links = () =>
        prisma.prayerSessionPoint
          .findMany({ where: { sessionId: s } })
          .then((rows) => rows.map((r) => r.pointId).sort());
      expect(await links()).toEqual([p1]);
      await pushOk(phoneA, [session(s, { pointIds: [p1, p2] })]);
      expect(await links()).toEqual([p1, p2].sort());
    });

    it('deleting a point a session lists: the point is a tombstone, the session keeps the link', async () => {
      const { phoneA, phoneB } = await newUser();
      const p = newId('p');
      const s = newId('s');
      await pushOk(phoneA, [
        point(p, { text: secret('Point to be removed about my cousin') }),
        session(s, { pointIds: [p] }),
      ]);
      const before = await pullAll(phoneB);
      await pushOk(phoneA, [deletePoint(p, T(0))]);

      // The session row is untouched (no new rev); its link stays, so the journal still
      // knows which point it was, and the point pulls as a delete with no text left.
      const after = await pullAll(phoneB, before.rev);
      expect(after.changes.map((c) => [c.type, c.op])).toEqual([
        ['prayerPoint', 'delete'],
      ]);
      expect(
        await prisma.prayerSessionPoint.count({ where: { sessionId: s } }),
      ).toBe(1);
      const full = await pullAll(phoneB);
      expect(
        latest(full.changes, 'prayerSession').get(s)?.data.pointIds,
      ).toEqual([p]);
      const row = await prisma.prayerPoint.findFirstOrThrow({
        where: { id: p },
      });
      expect(row).toMatchObject({
        themes: [],
        testimonyEnc: null,
        deletedAt: NOW,
      });
    });
  });

  describe('logs', () => {
    it('a push and a pull are logged by method and path only, never with the text', async () => {
      const { phoneA } = await newUser();
      const marker = secret(`Zebra-${RUN}-pray-for-Olumide-secret`);
      const start = logLines.length;
      await pushOk(phoneA, [
        point(newId('p'), { text: marker, testimony: marker }),
        session(newId('s'), { note: marker }),
        note({ stoodOut: marker, verses: [marker.slice(0, 90)], action: marker }),
        // A refused change carrying the text, too.
        point(newId('p'), { text: marker, verses: [{ ref: 'Nowhere 1:1', suggested: true }] }),
      ]); // prettier-ignore
      await pullAll(phoneA);
      const mine = logLines.slice(start).join('\n');
      // Logging is on: the requests are there.
      expect(mine).toContain('/v1/sync/push');
      expect(mine).toContain('/v1/sync/pull');
      expect(mine).not.toContain(marker);
      expect(mine).not.toContain('Olumide');
    });

    it('nothing pushed anywhere in this file reached a log line', () => {
      const all = logLines.join('\n');
      expect(all.length).toBeGreaterThan(0);
      for (const text of SECRETS) expect(all).not.toContain(text);
    });
  });
});
