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
import {
  addDays,
  localDateToDb,
  localToday,
  weekStart,
} from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import { CircleRole, Track } from '../src/generated/prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { BOARD_CLOCK } from '../src/modules/circles/board/board.clock';
import {
  BoardService,
  boardCacheKey,
} from '../src/modules/circles/board/board.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { Circle } from '../src/types/circle.types';

/**
 * Block 4.6: boards. Ticks, sessions and gap covers are written straight to the database
 * (gap covers have no endpoint until 4.7), except where the sync push itself is under test.
 * The board's clock is pinned per test; sync keeps the real clock.
 */

jest.setTimeout(60_000);

const DOMAIN = '@boards-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const CHALLENGES_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/challenges.json'), 'utf8'),
) as unknown;

const LAGOS = 'Africa/Lagos';
const LONDON = 'Europe/London';
const LA = 'America/Los_Angeles';

type TestUser = { userId: string; access: string; email: string };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;

describe('Boards (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let boards: BoardService;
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
    return { userId: user.id, access: session.accessToken, email };
  }

  /** A circle owned by `owner` with the challenge started on `startedOn`. */
  async function newCircle(
    owner: TestUser,
    opts: {
      type?: 'family' | 'group' | 'partner';
      challenge?: string | null;
      startedOn?: string;
      joinedAt?: Date;
    } = {},
  ): Promise<string> {
    const challenge =
      opts.challenge === null
        ? null
        : { id: opts.challenge ?? 'prayer-21', minutes: 30 };
    const res = await http()
      .post('/v1/circles')
      .set(auth(owner))
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Board circle', type: opts.type ?? 'family', challenge })
      .expect(201);
    const id = dataOf<Circle>(res).id;
    if (opts.startedOn) {
      await prisma.circle.update({
        where: { id },
        data: { challengeStartOn: localDateToDb(opts.startedOn) },
      });
    }
    await prisma.circleMember.updateMany({
      where: { circleId: id },
      data: { joinedAt: opts.joinedAt ?? new Date('2026-01-01T00:00:00Z') },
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

  const session = (u: TestUser, day: string, minutes: number) =>
    prisma.prayerSession.create({
      data: {
        id: randomUUID(),
        userId: u.userId,
        localDate: localDateToDb(day),
        minutes,
        pointCount: 0,
        startedAt: new Date(`${day}T11:00:00Z`),
        finishedAt: new Date(`${day}T12:00:00Z`),
      },
    });

  /** What 4.7 will write: `by` stood in the gap for `forUser` on `day` (their calendar). */
  async function cover(
    circleId: string,
    by: TestUser,
    forUser: TestUser,
    day: string,
  ) {
    const s = await session(by, day, 10);
    await prisma.gapCover.create({
      data: {
        circleId,
        byUserId: by.userId,
        forUserId: forUser.userId,
        forLocalDate: localDateToDb(day),
        weekStart: localDateToDb(weekStart(day)),
        sessionId: s.id,
      },
    });
  }

  const getCircle = async (u: TestUser, id: string) =>
    dataOf<Circle>(
      keep(await http().get(`/v1/circles/${id}`).set(auth(u)).expect(200)),
    );
  const memberOf = (circle: Circle, u: TestUser) =>
    circle.members.find((m) => m.id === u.userId)!;
  const clearCache = (id: string) => redis.client.del(boardCacheKey(id));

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
    boards = app.get(BoardService);
    await seedChallenges(prisma, CHALLENGES_FILE);
    await cleanUsers();
  });

  afterEach(() => {
    pinned = null;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    // Nothing a member wrote ever reaches another member's board.
    const all = bodies.join('\n');
    expect(all).not.toContain('SECRET');
    expect(all).not.toContain(DOMAIN);
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  it('judges each member on their own local day (Lagos, London, Los Angeles around midnight)', async () => {
    // 23:30 UTC: Lagos is on the 16th (00:30), London and LA on the 15th.
    pinned = new Date('2026-12-15T23:30:00Z');
    const lagos = await newUser('Ada Lagos', LAGOS);
    const london = await newUser('Ben London', LONDON);
    const la = await newUser('Cy Angeles', LA);
    const id = await newCircle(lagos, { startedOn: '2026-12-10' });
    await addMember(id, london);
    await addMember(id, la);

    await tick(lagos, '2026-12-16'); // Lagos's today
    await session(lagos, '2026-12-16', 30);
    await tick(london, '2026-12-15'); // London's today
    await tick(la, '2026-12-16'); // not LA's day yet: doesn't count today

    let circle = await getCircle(lagos, id);
    expect(memberOf(circle, lagos)).toMatchObject({
      doneToday: true,
      detail: 'Prayed 30 min',
    });
    expect(memberOf(circle, london)).toMatchObject({
      doneToday: true,
      detail: 'Prayed today',
    });
    expect(memberOf(circle, la)).toMatchObject({
      doneToday: false,
      detail: '',
    });

    // An hour later London has reached the 16th: its tick was for the 15th. The cached
    // board no longer fits (a member's day turned), so it is computed again.
    pinned = new Date('2026-12-16T00:30:00Z');
    circle = await getCircle(london, id);
    expect(memberOf(circle, lagos).doneToday).toBe(true);
    expect(memberOf(circle, london).doneToday).toBe(false);
    expect(memberOf(circle, la).doneToday).toBe(false);

    // LA prays on their 15th.
    await tick(la, '2026-12-15');
    await boards.userChanged(la.userId);
    circle = await getCircle(la, id);
    expect(memberOf(circle, la).doneToday).toBe(true);
  });

  it('counts a reading challenge from the Bible track', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const a = await newUser('Femi Reader');
    const b = await newUser('Kunle Prayer');
    const id = await newCircle(a, {
      type: 'group',
      challenge: 'psalms-7',
      startedOn: '2026-12-14',
    });
    await addMember(id, b);
    await tick(a, '2026-12-15', Track.BIBLE);
    await tick(b, '2026-12-15', Track.PRAYER);
    const circle = await getCircle(a, id);
    expect(memberOf(circle, a)).toMatchObject({
      doneToday: true,
      detail: 'Read today',
    });
    expect(memberOf(circle, b).doneToday).toBe(false);
  });

  it('does not count supporters', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const doer = await newUser('Mummy Doer');
    const supporter = await newUser('Grandma Supporter');
    const id = await newCircle(doer, { startedOn: '2026-12-13' });
    await addMember(id, supporter, CircleRole.SUPPORTER);
    for (const day of ['2026-12-13', '2026-12-14', '2026-12-15']) {
      await tick(doer, day);
    }

    const circle = await getCircle(doer, id);
    expect(memberOf(circle, supporter)).toMatchObject({
      role: 'supporter',
      doneToday: false,
      detail: 'Cheering',
    });
    const board = (await boards.computeBoard(id))!;
    expect(board).toMatchObject({
      countedCount: 1,
      doneCount: 1,
      streak: 3, // the supporter never prayed, and never breaks it
    });
    expect(BoardService.notDoneToday(board)).toEqual([]);
  });

  it('counts a gap cover, and the cache is cleared when one is made', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const owner = await newUser('Bisi Owner');
    const missed = await newUser('Daddy Missed');
    const id = await newCircle(owner, { startedOn: '2026-12-14' });
    await addMember(id, missed);
    await tick(owner, '2026-12-15');

    let circle = await getCircle(owner, id);
    expect(memberOf(circle, missed).doneToday).toBe(false);
    expect(await redis.client.exists(boardCacheKey(id))).toBe(1);

    await cover(id, owner, missed, '2026-12-15');
    // Still the cached board (60 s) until 4.7's hook clears it.
    circle = await getCircle(owner, id);
    expect(memberOf(circle, missed).doneToday).toBe(false);

    await boards.circleChanged(id);
    expect(await redis.client.exists(boardCacheKey(id))).toBe(0);
    circle = await getCircle(missed, id);
    expect(memberOf(circle, missed)).toMatchObject({
      doneToday: true,
      detail: 'Covered by Bisi Owner',
    });
    const board = (await boards.computeBoard(id))!;
    expect(board.doneCount).toBe(2);
    expect(board.members.find((m) => m.userId === missed.userId)).toMatchObject(
      { done: false, covered: true },
    );
  });

  it('keeps the shared streak over several days, with a break and a cover', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const me = await newUser('Tobi Partner');
    const partner = await newUser('Ife Partner');
    const id = await newCircle(me, {
      type: 'partner',
      startedOn: '2026-12-05',
    });
    await addMember(id, partner);

    // Both: 5th–15th, except partner missed the 9th and the 12th.
    for (let i = 0; i <= 10; i++) {
      const day = addDays('2026-12-05', i);
      await tick(me, day);
      if (day !== '2026-12-09' && day !== '2026-12-12')
        await tick(partner, day);
    }

    let circle = await getCircle(me, id);
    expect(circle.partner?.streak).toBe(3); // 13th, 14th, 15th

    // I stood in the gap for the 12th: back to the 10th.
    await cover(id, me, partner, '2026-12-12');
    await boards.circleChanged(id);
    circle = await getCircle(me, id);
    expect(circle.partner?.streak).toBe(6);

    // The next day, before anyone has prayed: still 6 (counted from yesterday).
    pinned = new Date('2026-12-16T12:00:00Z');
    circle = await getCircle(me, id);
    expect(circle.partner?.streak).toBe(6);

    // A whole day missed by the partner: broken.
    pinned = new Date('2026-12-17T12:00:00Z');
    await tick(me, '2026-12-16');
    await boards.circleChanged(id);
    circle = await getCircle(me, id);
    expect(circle.partner?.streak).toBe(0);

    const board = (await boards.computeBoard(id))!;
    expect(BoardService.missedYesterday(board).map((m) => m.userId)).toEqual([
      partner.userId,
    ]);
  });

  it('fills the partner fields for each side', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const me = await newUser('Tobi Side');
    const partner = await newUser('Tolu Side');
    const id = await newCircle(me, {
      type: 'partner',
      startedOn: '2026-12-15',
    });

    // Alone: the placeholder.
    let circle = await getCircle(me, id);
    expect(circle.partner).toEqual({
      partnerId: '',
      streak: 0,
      focus: '',
      todayTracks: [],
    });

    await addMember(id, partner);
    await tick(partner, '2026-12-15', Track.BIBLE);
    await tick(partner, '2026-12-15', Track.PRAYER);
    await session(partner, '2026-12-15', 25);
    await tick(me, '2026-12-15', Track.PRAYER);
    await boards.circleChanged(id);

    circle = await getCircle(me, id);
    expect(circle.partner).toEqual({
      partnerId: partner.userId,
      streak: 1,
      focus: '',
      todayTracks: ['Bible', 'Prayer · 25 min'],
    });
    expect(memberOf(circle, partner)).toMatchObject({
      doneToday: true,
      detail: 'Prayed 25 min',
    });

    const theirs = await getCircle(partner, id);
    expect(theirs.partner).toEqual({
      partnerId: me.userId,
      streak: 1,
      focus: '',
      todayTracks: ['Prayer'],
    });
  });

  it('clears the cache after a sync push, and never shows private text', async () => {
    // Real clock: sync checks the date window against now.
    const owner = await newUser('Sade Owner');
    const member = await newUser('Wale Member');
    const id = await newCircle(owner, { joinedAt: new Date() });
    await addMember(id, member);
    const today = localToday(LAGOS);

    let circle = await getCircle(owner, id);
    expect(memberOf(circle, member).doneToday).toBe(false);
    expect(await redis.client.exists(boardCacheKey(id))).toBe(1);

    const finished = new Date(Date.now() - 60_000).toISOString();
    const pointId = randomUUID();
    const res = await http()
      .post('/v1/sync/push')
      .set(auth(member))
      .send({
        changes: [
          {
            type: 'prayerPoint',
            op: 'upsert',
            data: {
              id: pointId,
              text: 'SECRET point about my job',
              verses: [],
              updatedAt: finished,
            },
          },
          {
            type: 'prayerSession',
            op: 'upsert',
            data: {
              id: randomUUID(),
              date: today,
              minutes: 20,
              points: 1,
              note: 'SECRET what God said',
              pointIds: [pointId],
              finishedAt: finished,
            },
          },
        ],
      })
      .expect(200);
    expect(dataOf<{ rejected: unknown[] }>(res).rejected).toEqual([]);
    expect(await redis.client.exists(boardCacheKey(id))).toBe(0);

    circle = await getCircle(owner, id);
    expect(memberOf(circle, member)).toEqual({
      id: member.userId,
      name: 'Wale Member',
      color: expect.any(String) as string,
      role: 'doer',
      doneToday: true,
      detail: 'Prayed 20 min',
    });
  });

  it('reads every board with one query, then from the cache', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const a = await newUser('Query A');
    const b = await newUser('Query B');
    const c = await newUser('Query C');
    const one = await newCircle(a, { startedOn: '2026-12-10' });
    const two = await newCircle(a, {
      type: 'group',
      challenge: 'gospels-30',
      startedOn: '2026-12-01',
    });
    for (const id of [one, two]) {
      await addMember(id, b);
      await addMember(id, c, CircleRole.SUPPORTER);
    }
    await tick(b, '2026-12-15');
    await clearCache(one);
    await clearCache(two);

    const boardQueries = () =>
      spy.mock.calls.filter((call) =>
        (call[0] as unknown as string[]).join('?').includes('"GapCover"'),
      ).length;
    const spy = jest.spyOn(prisma, '$queryRaw');

    const first = keep(
      await http().get('/v1/circles').set(auth(a)).expect(200),
    );
    expect(dataOf<Circle[]>(first)).toHaveLength(2);
    expect(boardQueries()).toBe(1); // 2 circles, 6 member rows, one query

    keep(await http().get('/v1/circles').set(auth(a)).expect(200));
    expect(boardQueries()).toBe(1); // cached
  });

  it('computes without the cache when Redis is down', async () => {
    pinned = new Date('2026-12-15T12:00:00Z');
    const a = await newUser('Offline Redis');
    const id = await newCircle(a, { startedOn: '2026-12-15' });
    await tick(a, '2026-12-15');
    jest
      .spyOn(redis.client, 'mget')
      .mockRejectedValue(new Error('Connection is closed.'));
    jest.spyOn(redis.client, 'multi').mockImplementation(() => {
      throw new Error('Connection is closed.');
    });
    const circle = await getCircle(a, id);
    expect(memberOf(circle, a).doneToday).toBe(true);
  });
});
