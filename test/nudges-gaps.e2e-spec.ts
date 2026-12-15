import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { localDateToDb, localToday } from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import { CircleRole, Track } from '../src/generated/prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { BOARD_CLOCK } from '../src/modules/circles/board/board.clock';
import { boardCacheKey } from '../src/modules/circles/board/board.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { Circle } from '../src/types/circle.types';

/**
 * Block 4.7: nudges and stand in the gap. Sessions and ticks are written straight to the
 * database (except one real sync push); the board's clock (which the routes use for "today")
 * is pinned per test.
 */

jest.setTimeout(60_000);

const DOMAIN = '@nudges-gaps-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const CHALLENGES_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/challenges.json'), 'utf8'),
) as unknown;

const LAGOS = 'Africa/Lagos';
const LA = 'America/Los_Angeles';
const SECRET = 'SECRET what God said to me';

type TestUser = { userId: string; access: string; name: string };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) =>
  (res.body as { error: { code: string } }).error.code;

describe('Nudges and stand in the gap (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let pinned: Date | null = null;
  let counter = 0;
  const bodies: string[] = [];

  const http = () => request(app.getHttpServer());
  const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.access}` });
  const keep = (res: request.Response) => {
    bodies.push(JSON.stringify(res.body ?? null));
    return res;
  };

  async function newUser(name: string, timezone = LAGOS): Promise<TestUser> {
    const email = `u-${++counter}-${Date.now()}${DOMAIN}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(app.get(CryptoService), {
          email,
          name,
          passwordHash: await hashPassword(PASSWORD),
        }),
        timezone,
      },
    });
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { userId: user.id, access: session.accessToken, name };
  }

  async function newCircle(
    owner: TestUser,
    opts: {
      type?: 'family' | 'group' | 'partner';
      challenge?: string;
      startedOn?: string;
      perWeek?: number;
    } = {},
  ): Promise<string> {
    const res = await http()
      .post('/v1/circles')
      .set(auth(owner))
      .set('Idempotency-Key', randomUUID())
      .send({
        name: 'Help circle',
        type: opts.type ?? 'family',
        challenge: { id: opts.challenge ?? 'prayer-21', minutes: 30 },
      })
      .expect(201);
    const id = dataOf<Circle>(res).id;
    await prisma.circle.update({
      where: { id },
      data: {
        challengeStartOn: localDateToDb(opts.startedOn ?? '2026-12-10'),
        standInGapPerWeek: opts.perWeek ?? 1,
      },
    });
    await prisma.circleMember.updateMany({
      where: { circleId: id },
      data: { joinedAt: new Date('2026-01-01T00:00:00Z') },
    });
    return id;
  }

  const addMember = (
    circleId: string,
    u: TestUser,
    role: CircleRole = CircleRole.DOER,
  ) =>
    prisma.circleMember.create({
      data: {
        circleId,
        userId: u.userId,
        role,
        joinedAt: new Date('2026-01-02T00:00:00Z'),
      },
    });

  const tick = (u: TestUser, day: string, track: Track = Track.PRAYER) =>
    prisma.dayTrack.create({
      data: {
        id: randomUUID(),
        userId: u.userId,
        localDate: localDateToDb(day),
        track,
        doneAt: new Date(`${day}T12:00:00Z`),
      },
    });

  /** A prayer session (finished unless `finished: false`), with a private note. */
  async function session(
    u: TestUser,
    day: string,
    finished = true,
  ): Promise<string> {
    const id = randomUUID();
    await prisma.prayerSession.create({
      data: {
        id,
        userId: u.userId,
        localDate: localDateToDb(day),
        minutes: 15,
        pointCount: 0,
        noteEnc: Buffer.from(SECRET),
        startedAt: new Date(`${day}T10:00:00Z`),
        finishedAt: finished ? new Date(`${day}T10:15:00Z`) : null,
      },
    });
    return id;
  }

  const nudge = (u: TestUser, circleId: string, memberId: string) =>
    http()
      .post(`/v1/circles/${circleId}/nudges`)
      .set(auth(u))
      .set('Idempotency-Key', randomUUID())
      .send({ memberId })
      .then(keep);
  const gap = (
    u: TestUser,
    circleId: string,
    memberId: string,
    sessionId: string,
    key = randomUUID(),
  ) =>
    http()
      .post(`/v1/circles/${circleId}/gaps`)
      .set(auth(u))
      .set('Idempotency-Key', key)
      .send({ memberId, sessionId })
      .then(keep);
  const getCircle = async (u: TestUser, id: string) =>
    dataOf<Circle>(
      keep(await http().get(`/v1/circles/${id}`).set(auth(u)).expect(200)),
    );
  const memberOf = (circle: Circle, u: TestUser) =>
    circle.members.find((m) => m.id === u.userId)!;
  const inboxOf = (u: TestUser) =>
    prisma.inboxItem.findMany({
      where: { userId: u.userId },
      orderBy: { createdAt: 'asc' },
      select: { title: true, body: true, href: true },
    });
  const outboxOf = (u: TestUser) =>
    prisma.pushOutbox.findMany({
      where: { userId: u.userId },
      select: { kind: true, circleId: true, payload: true },
    });

  const cleanUsers = async () => {
    await prisma.circle.deleteMany({
      where: { members: { some: { user: { email: { endsWith: DOMAIN } } } } },
    });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(BOARD_CLOCK)
      .useValue(() => pinned ?? new Date())
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await seedChallenges(prisma, CHALLENGES_FILE);
    await cleanUsers();
  });

  beforeEach(async () => {
    // Every test starts with fresh rate-limit and idempotency counters.
    await redis.client.flushdb();
  });

  afterEach(() => {
    pinned = null;
  });

  afterAll(async () => {
    // Nothing private (a session's note, an email) in any response.
    const all = bodies.join('\n');
    expect(all).not.toContain('SECRET');
    expect(all).not.toContain(DOMAIN);
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  describe('nudges', () => {
    it('one per sender, person, circle and day; tells the member with no private text', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);

      const res = await nudge(ada, id, bisi.userId);
      expect(res.status).toBe(201);
      const circle = dataOf<Circle>(res);
      expect(circle.id).toBe(id);
      expect(circle.nudgedToday).toEqual([bisi.userId]);
      expect(circle.gaps).toEqual({ coveredToday: [], leftThisWeek: 1 });

      const again = await nudge(ada, id, bisi.userId);
      expect(again.status).toBe(409);
      expect(codeOf(again)).toBe('NUDGE_ALREADY_SENT');
      expect(await prisma.nudge.count({ where: { circleId: id } })).toBe(1);

      // Bisi's own view: she nudged nobody.
      expect((await getCircle(bisi, id)).nudgedToday).toEqual([]);
      // Bisi can nudge Ada (a different pair).
      expect((await nudge(bisi, id, ada.userId)).status).toBe(201);

      // Day 6 of the challenge (started on the 10th), 30 minutes.
      expect(await inboxOf(bisi)).toEqual([
        {
          title: 'Ada nudged you',
          body: 'Help circle · Day 6. Your 30 minutes are waiting.',
          href: `/circles/${id}`,
        },
      ]);
      const [push] = await outboxOf(bisi);
      expect(push).toMatchObject({ kind: 'nudge', circleId: id });
      expect(JSON.stringify(push.payload)).not.toContain('SECRET');

      // The next day (the sender's) the nudge is allowed again.
      pinned = new Date('2026-12-16T09:00:00Z');
      expect((await nudge(ada, id, bisi.userId)).status).toBe(201);
      expect(await prisma.nudge.count({ where: { circleId: id } })).toBe(3);
    });

    it('uses the sender’s local day', async () => {
      // 23:30 UTC on the 15th: Lagos is on the 16th, Los Angeles on the 15th.
      pinned = new Date('2026-12-15T22:30:00Z'); // Lagos 23:30 on the 15th
      const lagos = await newUser('Ada Lagos', LAGOS);
      const la = await newUser('Cy Angeles', LA);
      const id = await newCircle(lagos);
      await addMember(id, la);

      expect((await nudge(lagos, id, la.userId)).status).toBe(201);
      pinned = new Date('2026-12-15T23:30:00Z'); // Lagos's 16th, still LA's 15th
      expect((await nudge(lagos, id, la.userId)).status).toBe(201);
      const rows = await prisma.nudge.findMany({
        where: { circleId: id },
        orderBy: { createdAt: 'asc' },
      });
      expect(rows.map((r) => r.localDate.toISOString().slice(0, 10))).toEqual([
        '2026-12-15',
        '2026-12-16',
      ]);
      // A reading challenge and a nudge from LA: LA's own day and the reading text.
      const reading = await newCircle(la, { challenge: 'gospels-30' });
      await addMember(reading, lagos);
      // Lagos (the 16th) has read on the 15th only: not done today.
      await tick(lagos, '2026-12-15', Track.BIBLE);
      expect((await nudge(la, reading, lagos.userId)).status).toBe(201);
      const items = await inboxOf(lagos);
      expect(items[items.length - 1].body).toBe(
        'Help circle · Day 7. Today’s reading is waiting.',
      );
    });

    it('refuses yourself, supporters, people done or covered, and non-members', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const done = await newUser('Dayo');
      const fan = await newUser('Fola');
      const covered = await newUser('Kemi');
      const outsider = await newUser('Olu');
      const id = await newCircle(ada);
      await addMember(id, done);
      await addMember(id, fan, CircleRole.SUPPORTER);
      await addMember(id, covered);
      await tick(done, '2026-12-15');
      const s = await session(fan, '2026-12-15');
      expect((await gap(fan, id, covered.userId, s)).status).toBe(201);

      const cases: [string, number, string][] = [
        [ada.userId, 400, 'NOT_FOR_YOURSELF'],
        ['me', 400, 'NOT_FOR_YOURSELF'],
        [fan.userId, 409, 'MEMBER_NOT_DOER'],
        [done.userId, 409, 'MEMBER_ALREADY_DONE'],
        [covered.userId, 409, 'MEMBER_ALREADY_COVERED'],
        [outsider.userId, 404, 'MEMBER_NOT_FOUND'],
      ];
      for (const [memberId, status, code] of cases) {
        const res = await nudge(ada, id, memberId);
        expect([memberId, res.status, codeOf(res)]).toEqual([
          memberId,
          status,
          code,
        ]);
      }
      const bad = await nudge(ada, id, 'not an id!');
      expect(bad.status).toBe(400);
      expect(codeOf(bad)).toBe('VALIDATION_FAILED');
      await http()
        .post(`/v1/circles/${id}/nudges`)
        .set(auth(ada))
        .send({ memberId: done.userId })
        .expect(400); // no Idempotency-Key
    });
  });

  describe('stand in the gap', () => {
    it('covers a member: board, counts, the circle response and a notification', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const tobi = await newUser('Tobi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      await addMember(id, tobi);
      const s = await session(ada, '2026-12-15');

      // Tobi's view is cached before the cover.
      let tobiView = await getCircle(tobi, id);
      expect(memberOf(tobiView, bisi)).toMatchObject({
        doneToday: false,
        detail: '',
      });
      expect(await redis.client.exists(boardCacheKey(id))).toBe(1);

      const key = randomUUID();
      const res = await gap(ada, id, bisi.userId, s, key);
      expect(res.status).toBe(201);
      const circle = dataOf<Circle>(res);
      expect(memberOf(circle, bisi)).toMatchObject({
        doneToday: true,
        detail: 'Covered by Ada',
      });
      expect(circle.gaps).toEqual({
        coveredToday: [bisi.userId],
        leftThisWeek: 0,
      });

      // The cache was cleared: Tobi sees the cover at once.
      tobiView = await getCircle(tobi, id);
      expect(memberOf(tobiView, bisi).doneToday).toBe(true);
      expect(tobiView.gaps).toEqual({ coveredToday: [], leftThisWeek: 1 });

      // A retry with the same key replays; nothing new is written.
      const replay = await gap(ada, id, bisi.userId, s, key);
      expect(replay.status).toBe(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(await prisma.gapCover.count({ where: { circleId: id } })).toBe(1);

      const row = await prisma.gapCover.findFirstOrThrow({
        where: { circleId: id },
      });
      expect(row).toMatchObject({
        byUserId: ada.userId,
        forUserId: bisi.userId,
        sessionId: s,
      });
      expect(row.forLocalDate.toISOString().slice(0, 10)).toBe('2026-12-15');
      expect(row.weekStart.toISOString().slice(0, 10)).toBe('2026-12-14');

      // Counting rule: a cover never ticks the covered person's own day.
      expect(
        await prisma.dayTrack.count({ where: { userId: bisi.userId } }),
      ).toBe(0);

      expect(await inboxOf(bisi)).toEqual([
        {
          title: 'Ada stood in the gap for you',
          body: 'Ada prayed for you today. Your shared streak is safe.',
          href: `/circles/${id}`,
        },
      ]);
      const pushes = await outboxOf(bisi);
      expect(pushes).toEqual([
        expect.objectContaining({ kind: 'gapCover', circleId: id }),
      ]);
      expect(JSON.stringify(pushes)).not.toContain('SECRET');
      expect(await inboxOf(tobi)).toEqual([]);
    });

    it('needs the caller’s own finished session from their today, used once', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const kemi = await newUser('Kemi');
      const id = await newCircle(ada, { perWeek: 5 });
      await addMember(id, bisi);
      await addMember(id, kemi);

      const unfinished = await session(ada, '2026-12-15', false);
      let res = await gap(ada, id, bisi.userId, unfinished);
      expect([res.status, codeOf(res)]).toEqual([409, 'SESSION_NOT_FINISHED']);

      const bisis = await session(bisi, '2026-12-15');
      res = await gap(ada, id, kemi.userId, bisis); // someone else's session
      expect([res.status, codeOf(res)]).toEqual([404, 'SESSION_NOT_FOUND']);
      res = await gap(ada, id, bisi.userId, randomUUID()); // never pushed
      expect([res.status, codeOf(res)]).toEqual([404, 'SESSION_NOT_FOUND']);

      const yesterday = await session(ada, '2026-12-14');
      res = await gap(ada, id, bisi.userId, yesterday);
      expect([res.status, codeOf(res)]).toEqual([409, 'SESSION_NOT_TODAY']);

      const today = await session(ada, '2026-12-15');
      expect((await gap(ada, id, bisi.userId, today)).status).toBe(201);
      res = await gap(ada, id, kemi.userId, today); // the same session again
      expect([res.status, codeOf(res)]).toEqual([409, 'SESSION_ALREADY_USED']);

      // ...also in another circle.
      const other = await newCircle(ada, { perWeek: 5 });
      await addMember(other, kemi);
      res = await gap(ada, other, kemi.userId, today);
      expect([res.status, codeOf(res)]).toEqual([409, 'SESSION_ALREADY_USED']);

      res = await gap(ada, id, ada.userId, await session(ada, '2026-12-15'));
      expect([res.status, codeOf(res)]).toEqual([400, 'NOT_FOR_YOURSELF']);
      expect(
        await prisma.gapCover.count({ where: { byUserId: ada.userId } }),
      ).toBe(1);
    });

    it('one cover per member per day; done members and supporters can’t be covered', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const tobi = await newUser('Tobi');
      const fan = await newUser('Fola');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      await addMember(id, tobi);
      await addMember(id, fan, CircleRole.SUPPORTER);

      expect(
        (await gap(ada, id, bisi.userId, await session(ada, '2026-12-15')))
          .status,
      ).toBe(201);
      // Tobi has his own allowance, but Bisi is already covered today.
      let res = await gap(
        tobi,
        id,
        bisi.userId,
        await session(tobi, '2026-12-15'),
      );
      expect([res.status, codeOf(res)]).toEqual([
        409,
        'MEMBER_ALREADY_COVERED',
      ]);

      await tick(tobi, '2026-12-15');
      res = await gap(fan, id, tobi.userId, await session(fan, '2026-12-15'));
      expect([res.status, codeOf(res)]).toEqual([409, 'MEMBER_ALREADY_DONE']);
      res = await gap(tobi, id, fan.userId, await session(tobi, '2026-12-15'));
      expect([res.status, codeOf(res)]).toEqual([409, 'MEMBER_NOT_DOER']);

      // The next day Bisi can be covered again (Ada's week allowance is used, Tobi's isn't).
      pinned = new Date('2026-12-16T09:00:00Z');
      res = await gap(tobi, id, bisi.userId, await session(tobi, '2026-12-16'));
      expect(res.status).toBe(201);
    });

    it('enforces the weekly limit (Monday to Sunday on the coverer’s calendar)', async () => {
      pinned = new Date('2026-12-15T09:00:00Z'); // a Tuesday
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const kemi = await newUser('Kemi');
      const id = await newCircle(ada, { perWeek: 2 });
      await addMember(id, bisi);
      await addMember(id, kemi);

      expect(
        (await gap(ada, id, bisi.userId, await session(ada, '2026-12-15')))
          .status,
      ).toBe(201);
      const second = await gap(
        ada,
        id,
        kemi.userId,
        await session(ada, '2026-12-15'),
      );
      expect(second.status).toBe(201);
      expect(dataOf<Circle>(second).gaps?.leftThisWeek).toBe(0);

      pinned = new Date('2026-12-20T09:00:00Z'); // Sunday, same week
      let res = await gap(
        ada,
        id,
        bisi.userId,
        await session(ada, '2026-12-20'),
      );
      expect([res.status, codeOf(res)]).toEqual([409, 'GAP_LIMIT_REACHED']);

      pinned = new Date('2026-12-21T09:00:00Z'); // Monday: a new week
      expect((await getCircle(ada, id)).gaps).toEqual({
        coveredToday: [],
        leftThisWeek: 2,
      });
      res = await gap(ada, id, bisi.userId, await session(ada, '2026-12-21'));
      expect(res.status).toBe(201);
    });

    it('two covers at once: exactly one passes the weekly limit', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const kemi = await newUser('Kemi');
      const id = await newCircle(ada, { perWeek: 1 });
      await addMember(id, bisi);
      await addMember(id, kemi);
      const [s1, s2] = [
        await session(ada, '2026-12-15'),
        await session(ada, '2026-12-15'),
      ];

      const results = await Promise.all([
        gap(ada, id, bisi.userId, s1),
        gap(ada, id, kemi.userId, s2),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(codeOf(results.find((r) => r.status === 409)!)).toBe(
        'GAP_LIMIT_REACHED',
      );
      expect(await prisma.gapCover.count({ where: { circleId: id } })).toBe(1);
    });

    it('two coverers at once for one member, and one session in two circles at once', async () => {
      pinned = new Date('2026-12-15T09:00:00Z');
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const tobi = await newUser('Tobi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      await addMember(id, tobi);

      const both = await Promise.all([
        gap(ada, id, bisi.userId, await session(ada, '2026-12-15')),
        gap(tobi, id, bisi.userId, await session(tobi, '2026-12-15')),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(codeOf(both.find((r) => r.status === 409)!)).toBe(
        'MEMBER_ALREADY_COVERED',
      );

      const kemi = await newUser('Kemi');
      const c1 = await newCircle(kemi);
      const c2 = await newCircle(kemi);
      const dayo = await newUser('Dayo');
      await addMember(c1, dayo);
      await addMember(c2, dayo);
      const s = await session(kemi, '2026-12-15');
      const race = await Promise.all([
        gap(kemi, c1, dayo.userId, s),
        gap(kemi, c2, dayo.userId, s),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(codeOf(race.find((r) => r.status === 409)!)).toBe(
        'SESSION_ALREADY_USED',
      );
    });

    it('time zones: the session is the coverer’s today, the cover the member’s today', async () => {
      // 23:30 UTC on the 15th: Lagos is on the 16th, Los Angeles on the 15th.
      pinned = new Date('2026-12-15T23:30:00Z');
      const lagos = await newUser('Ada Lagos', LAGOS);
      const la = await newUser('Cy Angeles', LA);
      const id = await newCircle(lagos, { type: 'partner' });
      await addMember(id, la);

      // Lagos's session from the 15th is yesterday for Lagos.
      let res = await gap(
        lagos,
        id,
        la.userId,
        await session(lagos, '2026-12-15'),
      );
      expect([res.status, codeOf(res)]).toEqual([409, 'SESSION_NOT_TODAY']);

      res = await gap(lagos, id, la.userId, await session(lagos, '2026-12-16'));
      expect(res.status).toBe(201);
      const row = await prisma.gapCover.findFirstOrThrow({
        where: { circleId: id },
      });
      expect(row.forLocalDate.toISOString().slice(0, 10)).toBe('2026-12-15');
      expect(row.weekStart.toISOString().slice(0, 10)).toBe('2026-12-14');

      // LA sees it on its own today, as the partner's stand-in (no note kept).
      let laView = await getCircle(la, id);
      expect(memberOf(laView, la)).toMatchObject({ doneToday: true });
      expect(laView.partner?.stoodInGap).toEqual({
        note: '',
        date: '2026-12-15',
      });
      expect((await getCircle(lagos, id)).gaps?.coveredToday).toEqual([
        la.userId,
      ]);

      // The next LA day it is still shown (yesterday), the day after it is gone.
      pinned = new Date('2026-12-16T20:00:00Z'); // LA's 16th
      laView = await getCircle(la, id);
      expect(laView.partner?.stoodInGap).toEqual({
        note: '',
        date: '2026-12-15',
      });
      expect((await getCircle(lagos, id)).gaps?.coveredToday).toEqual([]);
      pinned = new Date('2026-12-17T20:00:00Z');
      expect((await getCircle(la, id)).partner?.stoodInGap).toBeUndefined();
    });

    it('works with a session pushed by sync (real clock)', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const sessionId = randomUUID();
      const finished = new Date(Date.now() - 60_000).toISOString();
      await http()
        .post('/v1/sync/push')
        .set(auth(ada))
        .send({
          changes: [
            {
              type: 'prayerSession',
              op: 'upsert',
              data: {
                id: sessionId,
                date: localToday(LAGOS),
                minutes: 20,
                points: 0,
                note: SECRET,
                finishedAt: finished,
              },
            },
          ],
        })
        .expect(200);
      const res = await gap(ada, id, bisi.userId, sessionId);
      expect(res.status).toBe(201);
      expect(memberOf(dataOf<Circle>(res), bisi).detail).toBe('Covered by Ada');
    });
  });

  it('outsiders, malformed and unknown circles get 404 CIRCLE_NOT_FOUND', async () => {
    pinned = new Date('2026-12-15T09:00:00Z');
    const ada = await newUser('Ada');
    const bisi = await newUser('Bisi');
    const eve = await newUser('Eve');
    const id = await newCircle(ada);
    await addMember(id, bisi);
    const s = await session(eve, '2026-12-15');

    for (const circleId of [id, randomUUID(), 'not-a-uuid']) {
      const n = await nudge(eve, circleId, bisi.userId);
      expect([n.status, codeOf(n)]).toEqual([404, 'CIRCLE_NOT_FOUND']);
      const g = await gap(eve, circleId, bisi.userId, s);
      expect([g.status, codeOf(g)]).toEqual([404, 'CIRCLE_NOT_FOUND']);
    }
    // A member who left is an outsider too.
    await prisma.circleMember.updateMany({
      where: { circleId: id, userId: bisi.userId },
      data: { leftAt: new Date() },
    });
    const left = await nudge(bisi, id, ada.userId);
    expect([left.status, codeOf(left)]).toEqual([404, 'CIRCLE_NOT_FOUND']);
    expect(await prisma.nudge.count({ where: { circleId: id } })).toBe(0);
    expect(await prisma.gapCover.count({ where: { circleId: id } })).toBe(0);
    await http()
      .post(`/v1/circles/${id}/nudges`)
      .send({ memberId: bisi.userId })
      .expect(401);
  });

  it('the circle list carries nudgedToday and gaps too', async () => {
    pinned = new Date('2026-12-15T09:00:00Z');
    const ada = await newUser('Ada');
    const bisi = await newUser('Bisi');
    const id = await newCircle(ada, { perWeek: 3 });
    await addMember(id, bisi);
    await nudge(ada, id, bisi.userId);
    const list = dataOf<Circle[]>(
      keep(await http().get('/v1/circles').set(auth(ada)).expect(200)),
    );
    expect(list.find((c) => c.id === id)).toMatchObject({
      nudgedToday: [bisi.userId],
      gaps: { coveredToday: [], leftThisWeek: 3 },
    });
  });
});
