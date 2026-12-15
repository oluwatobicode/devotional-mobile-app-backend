import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { Options as PinoHttpOptions } from 'pino-http';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { addDays, localDateToDb, localToday } from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import { loggerConfig } from '../src/config/logger.config';
import { CircleRole, Platform, Track } from '../src/generated/prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';
import { BOARD_CLOCK } from '../src/modules/circles/board/board.clock';
import { BoardService } from '../src/modules/circles/board/board.service';
import { CircleEveningModule } from '../src/modules/circles/evening/circle-evening.module';
import {
  CircleEveningService,
  EVENING_CLOCK,
} from '../src/modules/circles/evening/circle-evening.service';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import {
  PushSenderService,
  RECEIPT_DELAY_MS,
} from '../src/modules/notifications/push-sender.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { AuthResult } from '../src/types/auth.types';
import type {
  Circle,
  CircleRequest,
  CircleRequestPage,
  Testimony,
  TestimonyPage,
} from '../src/types/circle.types';
import type { PullResult, PushResult } from '../src/types/sync.types';

/**
 * Phase 4 test agent: tests that cross block boundaries (4.0–4.9), with edge cases and races.
 *
 * - a full journey: sign up → circle with a challenge → invite → accept → sync → board → gap
 *   cover with a real synced session → nudge → inbox and outbox → testimony / Amen → request /
 *   "I prayed" (batched) → push sender → delete account with handover and cascades;
 * - sync against circles (a cover racing the member's own push, a session finished while it is
 *   used for a cover, a session can't be deleted by sync);
 * - +14 / −12 members around midnight: nudges, gaps, board, circle streak, the evening job;
 * - limits under parallel requests (20 circles, weekly gaps across circles, daily nudges, the
 *   nudge rate limit);
 * - idempotency on every idempotent Phase 4 route;
 * - privacy: logs, pushes, inbox and outbox rows, every Redis value; outsiders and leavers on
 *   every circle route; `pointId` only to its author;
 * - the push pipeline: batching, switches, a dead token, a token moved between users, sign-out,
 *   a stale receipt.
 *
 * The three findings that were "BUG: …" tests are fixed and pass as plain tests
 * (docs/build-plan.md "Phase 4 test agent" and "Phase 4 fixes").
 */

jest.setTimeout(120_000);

// ── Logs: everything the app logs, captured ──────────────────────────────────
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

const DOMAIN = '@phase4-adv-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);
const MIN = 60_000;
const CHALLENGES_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/challenges.json'), 'utf8'),
) as unknown;
const PLANS_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/reading-plans.json'), 'utf8'),
) as unknown;

const LAGOS = 'Africa/Lagos';
/** UTC+14, the first zone into a new day. */
const KIRI = 'Pacific/Kiritimati';
/** UTC−12, the last zone out of a day. */
const MINUS12 = 'Etc/GMT+12';

/** Every distinctive private text this file writes; none may show up where it shouldn't. */
const SECRETS: string[] = [];
const secret = (what: string) => {
  const text = `${what} zq${RUN}s${SECRETS.length}`;
  SECRETS.push(text);
  return text;
};

type TestUser = {
  userId: string;
  access: string;
  name: string;
  email: string;
  token?: string;
};
type ErrorBody = { error: { code: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;
/** JSON of database rows (their `rev` is a BigInt). */
const rowsJson = (value: unknown) =>
  JSON.stringify(value, (_k, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  );

/** Stands in for Expo: records every message; tickets and receipts can be chosen. */
class FakePushProvider extends PushProvider {
  sent: PushMessage[] = [];
  ticketFor: (m: PushMessage, n: number) => PushTicket = (_m, n) => ({
    status: 'ok',
    id: `ticket-${RUN}-${n}`,
  });
  receipts = new Map<string, PushReceipt>();
  send(messages: PushMessage[]): Promise<PushTicket[]> {
    return Promise.resolve(
      messages.map((m) => {
        this.sent.push(m);
        return this.ticketFor(m, this.sent.length);
      }),
    );
  }
  getReceipts(ids: string[]): Promise<Map<string, PushReceipt>> {
    return Promise.resolve(
      new Map(
        ids.flatMap((id) => {
          const r = this.receipts.get(id);
          return r ? [[id, r] as const] : [];
        }),
      ),
    );
  }
  reset(): void {
    this.sent = [];
    this.ticketFor = (_m, n) => ({ status: 'ok', id: `ticket-${RUN}-${n}` });
    this.receipts.clear();
  }
}

describe('Phase 4 adversarial (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let rawRedis: Redis;
  let sender: PushSenderService;
  let evening: CircleEveningService;
  let boards: BoardService;
  const fake = new FakePushProvider();
  /** The board's (and the routes') "now"; null = the real clock. */
  let boardNow: Date | null = null;
  let eveningNow = new Date();
  let counter = 0;
  let ipCounter = 0;
  const bodies: string[] = [];

  const http = () => request(app.getHttpServer());
  const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.access}` });
  const keep = (res: request.Response) => {
    bodies.push(JSON.stringify(res.body ?? null));
    return res;
  };
  const nextIp = () =>
    `10.44.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  const nextToken = () => `ExponentPushToken[${RUN}-${++counter}]`;

  /** A user straight in the database, with a session (and Circle activity pushes on). */
  async function newUser(
    name: string,
    timezone = LAGOS,
    opts: { device?: boolean } = {},
  ): Promise<TestUser> {
    const email = `u-${++counter}-${RUN}${DOMAIN}`;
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
    await prisma.preferences.update({
      where: { userId: user.id },
      data: { notifyCircles: true },
    });
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    const u: TestUser = {
      userId: user.id,
      access: session.accessToken,
      name,
      email,
    };
    if (opts.device) {
      u.token = nextToken();
      await prisma.pushToken.create({
        data: { userId: user.id, token: u.token, platform: Platform.IOS },
      });
    }
    return u;
  }

  /** A user through POST /v1/auth/sign-up, with a push token registered over HTTP. */
  async function signUp(name: string, timezone = LAGOS): Promise<TestUser> {
    const email = `s-${++counter}-${RUN}${DOMAIN}`;
    const res = await http()
      .post('/v1/auth/sign-up')
      .set('X-Forwarded-For', nextIp())
      .send({ name, email, password: PASSWORD, timezone });
    expect(res.status).toBe(201);
    const result = dataOf<AuthResult>(res);
    const u: TestUser = {
      userId: result.user.id,
      access: result.accessToken,
      name,
      email,
      token: nextToken(),
    };
    await http()
      .post('/v1/me/push-token')
      .set(auth(u))
      .send({ token: u.token, platform: 'ios' })
      .expect(204);
    return u;
  }

  const createCircle = (
    u: TestUser,
    body: object = {
      name: `Dawn watch ${RUN}`,
      type: 'group',
      challenge: { id: 'prayer-21', minutes: 20 },
    },
    key: string = randomUUID(),
    path = '/v1/circles',
  ) =>
    http()
      .post(path)
      .set(auth(u))
      .set('Idempotency-Key', key)
      .send(body)
      .then(keep);

  /** A circle made through the API; challenge start and gap limit set straight after. */
  async function newCircle(
    owner: TestUser,
    opts: {
      challenge?: string | null;
      startedOn?: string;
      perWeek?: number;
      type?: 'family' | 'group' | 'partner';
    } = {},
  ): Promise<string> {
    const challenge =
      opts.challenge === null
        ? null
        : { id: opts.challenge ?? 'prayer-21', minutes: 30 };
    const res = await createCircle(owner, {
      name: `Help circle ${RUN}`,
      type: opts.type ?? 'group',
      challenge,
    });
    expect(res.status).toBe(201);
    const id = dataOf<Circle>(res).id;
    await prisma.circle.update({
      where: { id },
      data: {
        ...(opts.startedOn && {
          challengeStartOn: localDateToDb(opts.startedOn),
        }),
        standInGapPerWeek: opts.perWeek ?? 1,
      },
    });
    await prisma.circleMember.updateMany({
      where: { circleId: id },
      data: { joinedAt: new Date('2026-01-01T00:00:00Z') },
    });
    return id;
  }

  let joinOrder = 0;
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
        joinedAt: new Date(Date.UTC(2026, 0, 2, 0, 0, ++joinOrder)),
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

  /** A prayer session in the database (finished unless told), with a private note. */
  async function session(
    u: TestUser,
    day: string,
    finished = true,
    minutes = 15,
  ): Promise<string> {
    const id = randomUUID();
    await prisma.prayerSession.create({
      data: {
        id,
        userId: u.userId,
        localDate: localDateToDb(day),
        minutes,
        pointCount: 0,
        noteEnc: Buffer.from('not readable'),
        startedAt: new Date(`${day}T10:00:00Z`),
        finishedAt: finished ? new Date(`${day}T10:15:00Z`) : null,
      },
    });
    return id;
  }

  const syncPush = (u: TestUser, changes: unknown[]) =>
    http().post('/v1/sync/push').set(auth(u)).send({ changes }).then(keep);
  const syncPull = async (u: TestUser, since = '0') =>
    dataOf<PullResult>(
      keep(
        await http()
          .get(`/v1/sync/pull?since=${since}`)
          .set(auth(u))
          .expect(200),
      ),
    );
  const sessionChange = (
    id: string,
    date: string,
    minutes: number,
    note: string,
    finishedAt: string | null = new Date(Date.now() - MIN).toISOString(),
  ) => ({
    type: 'prayerSession',
    op: 'upsert',
    data: { id, date, minutes, points: 0, note, finishedAt },
  });

  const post = (
    u: TestUser,
    path: string,
    body: object,
    key: string = randomUUID(),
  ) =>
    http()
      .post(path)
      .set(auth(u))
      .set('Idempotency-Key', key)
      .send(body)
      .then(keep);
  const nudge = (
    u: TestUser,
    circleId: string,
    memberId: string,
    key?: string,
  ) => post(u, `/v1/circles/${circleId}/nudges`, { memberId }, key);
  const gap = (
    u: TestUser,
    circleId: string,
    memberId: string,
    sessionId: string,
    key?: string,
  ) => post(u, `/v1/circles/${circleId}/gaps`, { memberId, sessionId }, key);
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
    });
  const outboxOf = (u: TestUser) =>
    prisma.pushOutbox.findMany({
      where: { userId: u.userId },
      orderBy: { createdAt: 'asc' },
    });

  /**
   * Every value in the test Redis db (raw, no key prefix). The mail queue's jobs are left out:
   * a mail job carries its address by design (Phase 2), and nothing of Phase 4 goes there.
   */
  async function redisDump(): Promise<string> {
    const keys = (await rawRedis.keys('*')).filter(
      (k) => !k.includes('bull:mail:'),
    );
    const out: string[] = [];
    for (const key of keys) {
      const type = await rawRedis.type(key);
      out.push(key);
      if (type === 'string') out.push((await rawRedis.get(key)) ?? '');
      else if (type === 'hash')
        out.push(JSON.stringify(await rawRedis.hgetall(key)));
      else if (type === 'list')
        out.push(JSON.stringify(await rawRedis.lrange(key, 0, -1)));
      else if (type === 'set')
        out.push(JSON.stringify(await rawRedis.smembers(key)));
      else if (type === 'zset')
        out.push(JSON.stringify(await rawRedis.zrange(key, 0, -1)));
    }
    return out.join('\n');
  }

  const cleanUsers = async () => {
    await prisma.circle.deleteMany({ where: { name: { contains: RUN } } });
    await prisma.circle.deleteMany({
      where: { members: { some: { user: { email: { endsWith: DOMAIN } } } } },
    });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, PushSenderModule, CircleEveningModule],
    })
      .overrideProvider(BOARD_CLOCK)
      .useValue(() => boardNow ?? new Date())
      .overrideProvider(EVENING_CLOCK)
      .useValue(() => eveningNow)
      .overrideProvider(PushProvider)
      .useValue(fake)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    sender = app.get(PushSenderService);
    evening = app.get(CircleEveningService);
    boards = app.get(BoardService);
    rawRedis = new Redis(process.env.REDIS_URL!);
    await seedChallenges(prisma, CHALLENGES_FILE);
    // The plans test needs the catalogue (a fresh test database has none).
    await seedReadingPlans(prisma, PLANS_FILE);
    await cleanUsers();
  });

  beforeEach(async () => {
    fake.reset();
    boardNow = null;
    // Fresh rate-limit and idempotency counters, and only this test's push rows.
    await redis.client.flushdb();
    await prisma.pushOutbox.deleteMany({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    // Nothing private in any response body, ever: no notes, no other people's emails.
    // (A testimony or request's text is shown to members, so it's checked elsewhere.)
    const all = bodies.join('\n');
    expect(all).not.toContain('not readable');
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await rawRedis?.quit();
    await app?.close();
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('a full journey across 4.0–4.9 and 2.7', () => {
    it('sign up → circle → invite → sync → board → cover → nudge → wall → pushes → delete account', async () => {
      const today = localToday(LAGOS);
      const ada = await signUp('Ada');
      const bisi = await signUp('Bisi');
      const cy = await signUp('Cy');
      const dayo = await signUp('Dayo');
      for (const u of [ada, bisi, cy, dayo]) {
        await prisma.preferences.update({
          where: { userId: u.userId },
          data: { notifyCircles: true },
        });
      }

      // 4.4 create with a challenge (20 minutes); 4.5 the first code is on the response.
      const created = await createCircle(ada);
      expect(created.status).toBe(201);
      const circle = dataOf<Circle>(created);
      expect(circle.challenge).toMatchObject({
        id: 'prayer-21',
        minutes: 20,
        startedOn: today,
      });
      expect(circle.inviteCode).toMatch(/^LAMBA-[A-Z2-9]{4}$/);
      const code = circle.inviteCode!;

      // Look-up in the app's loose spelling, then accept (idempotent).
      const loose = code.replace('LAMBA-', '').toLowerCase();
      const preview = await http()
        .get(`/v1/invites/${loose}`)
        .set(auth(bisi))
        .then(keep);
      expect(preview.status).toBe(200);
      expect(JSON.stringify(preview.body)).not.toContain(DOMAIN);
      for (const u of [bisi, cy, dayo]) {
        const res = await post(u, `/v1/invites/${code}/accept`, {
          role: 'doer',
        });
        expect(res.status).toBe(201);
      }
      // The owner was told three times (memberJoined), nobody else.
      expect(
        (await inboxOf(ada)).filter((i) => i.title.includes('joined')),
      ).toHaveLength(3);

      // 3.4b + 4.6: Ada and Bisi push finished sessions; the board shows their minutes.
      const adaS1 = randomUUID();
      const adaS2 = randomUUID();
      const bisiS = randomUUID();
      const p1 = await syncPush(ada, [
        sessionChange(adaS1, today, 20, secret('ada note')),
        sessionChange(adaS2, today, 10, secret('ada cover note')),
      ]);
      expect(p1.status).toBe(200);
      expect(dataOf<PushResult>(p1).rejected).toEqual([]);
      const p2 = await syncPush(bisi, [
        sessionChange(bisiS, today, 25, secret('bisi note')),
      ]);
      expect(dataOf<PushResult>(p2).rejected).toEqual([]);

      let view = await getCircle(cy, circle.id);
      expect(memberOf(view, ada)).toMatchObject({
        doneToday: true,
        detail: 'Prayed 30 min',
      });
      expect(memberOf(view, bisi)).toMatchObject({
        doneToday: true,
        detail: 'Prayed 25 min',
      });
      expect(memberOf(view, cy)).toMatchObject({
        doneToday: false,
        detail: '',
      });

      // 4.7 Ada stands in the gap for Cy with her real synced session.
      const covered = await gap(ada, circle.id, cy.userId, adaS2);
      expect(covered.status).toBe(201);
      expect(memberOf(dataOf<Circle>(covered), cy)).toMatchObject({
        doneToday: true,
        detail: 'Covered by Ada',
      });
      // The same session can't cover Dayo too.
      const reuse = await gap(ada, circle.id, dayo.userId, adaS2);
      expect([reuse.status, codeOf(reuse)]).toEqual([
        409,
        'SESSION_ALREADY_USED',
      ]);

      // Bisi nudges Dayo: day 1 of the challenge, the circle's 20 minutes.
      expect((await nudge(bisi, circle.id, dayo.userId)).status).toBe(201);
      const dayoInbox = await inboxOf(dayo);
      expect(dayoInbox.map((i) => [i.title, i.body])).toContainEqual([
        'Bisi nudged you',
        `Dawn watch ${RUN} · Day 1. Your 20 minutes are waiting.`,
      ]);
      const cyInbox = await inboxOf(cy);
      expect(cyInbox.map((i) => i.title)).toContain(
        'Ada stood in the gap for you',
      );

      // Cy sees the cover item on a full pull too, in the app's shape.
      const pulled = await syncPull(cy);
      const items = pulled.changes.filter((c) => c.type === 'inboxItem');
      expect(items.length).toBe(cyInbox.length);
      expect(JSON.stringify(items)).not.toContain(DOMAIN);

      // 4.8 testimony with an Amen; a request with three "I prayed".
      const t = await post(ada, `/v1/circles/${circle.id}/testimonies`, {
        answered: secret('answered title'),
        text: secret('testimony text'),
        pointId: 'ada-point-1',
      });
      expect(t.status).toBe(201);
      const testimony = dataOf<Testimony>(t);
      const amen = await post(
        bisi,
        `/v1/circles/${circle.id}/testimonies/${testimony.id}/amen`,
        {},
      );
      expect(amen.status).toBe(200);
      expect(dataOf<Testimony>(amen)).toMatchObject({
        amens: 1,
        saidAmen: true,
      });
      expect(dataOf<Testimony>(amen).pointId).toBeUndefined();

      const r = await post(bisi, `/v1/circles/${circle.id}/requests`, {
        text: secret('request text'),
        pointId: 'bisi-point-1',
      });
      expect(r.status).toBe(201);
      const req = dataOf<CircleRequest>(r);
      for (const u of [ada, cy, dayo]) {
        const prayed = await post(
          u,
          `/v1/circles/${circle.id}/requests/${req.id}/prayers`,
          {},
        );
        expect(prayed.status).toBe(200);
      }
      const batched = (await outboxOf(bisi)).filter(
        (o) => o.kind === 'requestPrayed',
      );
      expect(batched).toHaveLength(1);
      expect(batched[0]).toMatchObject({ status: 'PENDING', batchCount: 3 });
      expect((batched[0].payload as { title: string }).title).toBe(
        'Ada and 2 others prayed for your request',
      );

      // 4.3: send what's due now, then the batch after its 15 minutes.
      await sender.sendDue(new Date());
      expect(fake.sent.some((m) => m.title.includes('prayed for'))).toBe(false);
      await sender.sendDue(new Date(Date.now() + 16 * MIN));
      const prayedPush = fake.sent.filter((m) =>
        m.title.includes('prayed for'),
      );
      expect(prayedPush).toHaveLength(1);
      expect(prayedPush[0].to).toBe(bisi.token);
      // Every push went to its own person's device.
      const tokenOf = new Map(
        [ada, bisi, cy, dayo].map((u) => [u.token!, u.userId]),
      );
      expect(fake.sent.every((m) => tokenOf.has(m.to))).toBe(true);

      // Privacy: no private text in pushes, inbox or outbox rows, or anywhere in Redis.
      const pushes = JSON.stringify(fake.sent);
      const ids = [ada, bisi, cy, dayo].map((u) => u.userId);
      const inboxRows = rowsJson(
        await prisma.inboxItem.findMany({ where: { userId: { in: ids } } }),
      );
      const outboxRows = rowsJson(
        await prisma.pushOutbox.findMany({ where: { userId: { in: ids } } }),
      );
      const redisAll = await redisDump();
      for (const s of SECRETS) {
        expect(pushes).not.toContain(s);
        expect(inboxRows).not.toContain(s);
        expect(outboxRows).not.toContain(s);
        expect(redisAll).not.toContain(s);
      }
      for (const u of [ada, bisi, cy, dayo]) {
        expect(pushes).not.toContain(u.email);
        expect(inboxRows).not.toContain(u.email);
        expect(redisAll).not.toContain(u.email);
      }
      expect(redisAll).not.toContain('ada-point-1');

      // 2.7 + 4.5: Ada (the owner) deletes her account.
      const del = await http()
        .delete('/v1/me')
        .set(auth(ada))
        .send({ password: PASSWORD })
        .then(keep);
      expect(del.status).toBe(200);

      // Ownership passes to the oldest member (Bisi), who is told.
      view = await getCircle(bisi, circle.id);
      expect(view.members.map((m) => m.id)).toEqual([
        bisi.userId,
        cy.userId,
        dayo.userId,
      ]);
      expect(memberOf(view, bisi).badge).toBe('owner');
      expect((await inboxOf(bisi)).map((i) => i.title)).toContain(
        `You now look after Dawn watch ${RUN}`,
      );
      // Ada's cover went with her session: Cy is no longer covered (the board isn't stale).
      expect(memberOf(view, cy)).toMatchObject({
        doneToday: false,
        detail: '',
      });
      expect(view.gaps).toEqual({ coveredToday: [], leftThisWeek: 1 });
      // Her testimony and her prayer for Bisi's request are gone.
      expect(view.testimonies).toEqual([]);
      expect(view.testimonyCount).toBe(0);
      expect(view.requests[0]).toMatchObject({ id: req.id, prayedCount: 2 });
      // Bisi still sees her own point id; Cy never does.
      expect(view.requests[0].pointId).toBe('bisi-point-1');
      expect(
        (await getCircle(cy, circle.id)).requests[0].pointId,
      ).toBeUndefined();

      // Every Phase 4 table: nothing of Ada's is left.
      const a = ada.userId;
      const left = {
        members: await prisma.circleMember.count({ where: { userId: a } }),
        nudges: await prisma.nudge.count({
          where: { OR: [{ fromUserId: a }, { toUserId: a }] },
        }),
        covers: await prisma.gapCover.count({
          where: { OR: [{ byUserId: a }, { forUserId: a }] },
        }),
        testimonies: await prisma.testimony.count({ where: { userId: a } }),
        amens: await prisma.testimonyAmen.count({ where: { userId: a } }),
        requests: await prisma.circleRequest.count({ where: { userId: a } }),
        prayers: await prisma.requestPrayer.count({ where: { userId: a } }),
        tokens: await prisma.pushToken.count({ where: { userId: a } }),
        outbox: await prisma.pushOutbox.count({ where: { userId: a } }),
        inbox: await prisma.inboxItem.count({ where: { userId: a } }),
        sessions: await prisma.prayerSession.count({ where: { userId: a } }),
      };
      expect(left).toEqual({
        members: 0,
        nudges: 0,
        covers: 0,
        testimonies: 0,
        amens: 0,
        requests: 0,
        prayers: 0,
        tokens: 0,
        outbox: 0,
        inbox: 0,
        sessions: 0,
      });
      // Her token is gone from Expo's list too: a push to her old device can't happen.
      expect(
        await prisma.pushToken.count({ where: { token: ada.token } }),
      ).toBe(0);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('sync against circles', () => {
    it('a gap cover racing the member’s own sync push: no 5xx, and the board ends done', async () => {
      const today = localToday(LAGOS);
      for (let round = 0; round < 4; round++) {
        const ada = await newUser('Ada');
        const bisi = await newUser('Bisi');
        const id = await newCircle(ada);
        await addMember(id, bisi);
        const s = await session(ada, today);
        const [cover, push] = await Promise.all([
          gap(ada, id, bisi.userId, s),
          syncPush(bisi, [
            sessionChange(randomUUID(), today, 12, secret('race note')),
          ]),
        ]);
        expect(push.status).toBe(200);
        expect([201, 409]).toContain(cover.status);
        if (cover.status === 409)
          expect(codeOf(cover)).toBe('MEMBER_ALREADY_DONE');
        const view = await getCircle(ada, id);
        // Her own prayer wins the line whichever came first.
        expect(memberOf(view, bisi)).toMatchObject({
          doneToday: true,
          detail: 'Prayed 12 min',
        });
      }
    });

    it('a member who finishes between the board read and the cover’s transaction is refused with MEMBER_ALREADY_DONE', async () => {
      const today = localToday(LAGOS);
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi', LAGOS, { device: true });
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const s = await session(ada, today);

      // Bisi's session (from her phone) commits right after the board was read.
      const original = boards.computeBoard.bind(boards) as (
        circleId: string,
        now?: Date,
      ) => ReturnType<BoardService['computeBoard']>;
      jest
        .spyOn(boards, 'computeBoard')
        .mockImplementation(async (circleId: string, now?: Date) => {
          const board = await original(circleId, now);
          const push = await syncPush(bisi, [
            sessionChange(randomUUID(), today, 9, secret('late note')),
          ]);
          expect(push.status).toBe(200);
          return board;
        });
      const res = await gap(ada, id, bisi.userId, s);
      jest.restoreAllMocks();

      // The transaction sees she is done (under her sync lock) and refuses, like a cover
      // asked a moment later: Ada's weekly cover isn't spent and Bisi isn't told.
      expect([res.status, codeOf(res)]).toEqual([409, 'MEMBER_ALREADY_DONE']);
      expect(await prisma.gapCover.count({ where: { circleId: id } })).toBe(0);
    });

    it('finishing the coverer’s session while it is used for a cover: 201 or SESSION_NOT_FINISHED, never 5xx', async () => {
      const today = localToday(LAGOS);
      const outcomes = new Set<string>();
      for (let round = 0; round < 4; round++) {
        const ada = await newUser('Ada');
        const bisi = await newUser('Bisi');
        const id = await newCircle(ada);
        await addMember(id, bisi);
        const s = randomUUID();
        const start = await syncPush(ada, [
          sessionChange(s, today, 15, '', null),
        ]);
        expect(
          dataOf<PushResult>(start.status === 200 ? start : start).rejected,
        ).toEqual([]);
        const [cover, finish] = await Promise.all([
          gap(ada, id, bisi.userId, s),
          syncPush(ada, [sessionChange(s, today, 15, secret('finish note'))]),
        ]);
        expect(finish.status).toBe(200);
        outcomes.add(`${cover.status}:${codeOf(cover) ?? ''}`);
        expect(['201:', '409:SESSION_NOT_FINISHED']).toContain(
          `${cover.status}:${codeOf(cover) ?? ''}`,
        );
      }
      expect(outcomes.size).toBeGreaterThan(0);
    });

    it('a session used for a cover can’t be deleted or un-finished by sync: the cover stays', async () => {
      const today = localToday(LAGOS);
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const s = randomUUID();
      await syncPush(ada, [sessionChange(s, today, 15, secret('n'))]);
      expect((await gap(ada, id, bisi.userId, s)).status).toBe(201);

      // There is no delete op for sessions (the app never deletes one).
      const del = await syncPush(ada, [
        {
          type: 'prayerSession',
          op: 'delete',
          data: { id: s, updatedAt: new Date().toISOString() },
        },
      ]);
      expect(del.status).toBeLessThan(500);
      if (del.status === 200) {
        expect(dataOf<PushResult>(del).rejected).toHaveLength(1);
      }
      // Re-sending it unfinished changes nothing (finishedAt is never cleared).
      const unfinish = await syncPush(ada, [
        sessionChange(s, today, 15, '', null),
      ]);
      expect(unfinish.status).toBe(200);
      const row = await prisma.prayerSession.findUnique({
        where: { userId_id: { userId: ada.userId, id: s } },
      });
      expect(row?.finishedAt).not.toBeNull();
      expect(await prisma.gapCover.count({ where: { circleId: id } })).toBe(1);
      expect(memberOf(await getCircle(bisi, id), bisi).detail).toBe(
        'Covered by Ada',
      );
    });

    it('a full resync (pull since 0) of a member gives their circle notifications only, in the app’s shape', async () => {
      const today = localToday(LAGOS);
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      expect((await nudge(ada, id, bisi.userId)).status).toBe(201);
      const s = await session(ada, today);
      expect((await gap(ada, id, bisi.userId, s)).status).toBe(201);

      const first = await syncPull(bisi);
      const again = await syncPull(bisi);
      const inbox = (p: PullResult) =>
        p.changes.filter((c) => c.type === 'inboxItem').map((c) => c.data);
      expect(inbox(first)).toHaveLength(2);
      expect(inbox(again)).toEqual(inbox(first));
      // Nothing of Ada's own data (her sessions) ever comes to Bisi.
      expect(first.changes.some((c) => c.type === 'prayerSession')).toBe(false);
      for (const item of inbox(first)) {
        expect(item).toMatchObject({ href: `/circles/${id}` });
        expect(JSON.stringify(item)).not.toContain(ada.userId);
      }
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('time zones: +14 and −12 around midnight', () => {
    // 10:30 UTC on 15 Dec: Kiritimati is at 00:30 on the 16th, −12 at 22:30 on the 14th.
    const AT = new Date('2026-12-15T10:30:00Z');

    it('nudges (sender’s day), gaps (member’s day), board and circle streak', async () => {
      boardNow = AT;
      const kiri = await newUser('Kiri', KIRI);
      const west = await newUser('West', MINUS12);
      const id = await newCircle(kiri, { startedOn: '2026-12-12', perWeek: 1 });
      await addMember(id, west);
      for (const d of [
        '2026-12-12',
        '2026-12-13',
        '2026-12-14',
        '2026-12-16',
      ]) {
        await tick(kiri, d);
      }
      for (const d of ['2026-12-12', '2026-12-13']) await tick(west, d);

      let view = await getCircle(kiri, id);
      expect(memberOf(view, kiri).doneToday).toBe(true); // her 16th
      expect(memberOf(view, west).doneToday).toBe(false); // his 14th

      // Kiri nudges West: the nudge is on Kiri's day (16th), the text on West's (day 3).
      expect((await nudge(kiri, id, west.userId)).status).toBe(201);
      const n = await prisma.nudge.findFirstOrThrow({
        where: { circleId: id },
      });
      expect(n.localDate.toISOString().slice(0, 10)).toBe('2026-12-16');
      expect((await inboxOf(west)).map((i) => i.body)).toContain(
        `Help circle ${RUN} · Day 3. Your 30 minutes are waiting.`,
      );

      // A session from Kiri's 15th is not her today.
      const old = await session(kiri, '2026-12-15');
      const stale = await gap(kiri, id, west.userId, old);
      expect([stale.status, codeOf(stale)]).toEqual([409, 'SESSION_NOT_TODAY']);
      // Her 16th's session covers West's 14th.
      const s = await session(kiri, '2026-12-16');
      const res = await gap(kiri, id, west.userId, s);
      expect(res.status).toBe(201);
      const cover = await prisma.gapCover.findFirstOrThrow({
        where: { circleId: id },
      });
      expect(cover.forLocalDate.toISOString().slice(0, 10)).toBe('2026-12-14');
      expect(cover.weekStart.toISOString().slice(0, 10)).toBe('2026-12-14');
      view = dataOf<Circle>(res);
      expect(memberOf(view, west)).toMatchObject({
        doneToday: true,
        detail: 'Covered by Kiri',
      });
      expect(view.gaps).toEqual({
        coveredToday: [west.userId],
        leftThisWeek: 0,
      });

      // Circle today = the earliest member's (West's 14th): 12, 13, 14 kept → 3.
      const board = await boards.computeBoard(id, AT);
      expect(board?.streak).toBe(3);

      // Two hours later West is on the 15th: the cover was for his 14th, so he is not covered
      // today; the streak keeps 12–14 (the 15th is still open).
      boardNow = new Date('2026-12-15T12:30:00Z');
      view = await getCircle(kiri, id);
      expect(memberOf(view, west)).toMatchObject({
        doneToday: false,
        detail: '',
      });
      expect(view.gaps?.coveredToday).toEqual([]);
      expect((await boards.computeBoard(id, boardNow))?.streak).toBe(3);
      // Kiri (still on her 16th) can't nudge West twice on her day; but West's day turned.
      const again = await nudge(kiri, id, west.userId);
      expect([again.status, codeOf(again)]).toEqual([
        409,
        'NUDGE_ALREADY_SENT',
      ]);
    });

    it('the evening job: 23:00 local for +14 and −12, 0 done → nothing, stops after the last day', async () => {
      const kiri = await newUser('Kiri', KIRI, { device: true });
      const west = await newUser('West', MINUS12, { device: true });
      // prayer-21 started 25 Nov: its last day is 15 Dec.
      const id = await newCircle(kiri, { startedOn: '2026-11-25' });
      await addMember(id, west);
      // Both turn the evening push on through the route (the default is off).
      for (const u of [kiri, west]) {
        const res = await http()
          .patch(`/v1/circles/${id}/me/notifications`)
          .set(auth(u))
          .send({ evening: true })
          .then(keep);
        expect(res.status).toBe(200);
      }
      const eveningRows = () =>
        prisma.pushOutbox.findMany({
          where: { kind: 'circleEvening', circleId: id },
          orderBy: { createdAt: 'asc' },
        });

      // Kiri's 23:10 on the 15th (09:10 UTC); West is at 21:10 on the 14th. Nobody done → nothing.
      eveningNow = new Date('2026-12-15T09:10:00Z');
      await evening.run();
      expect(await eveningRows()).toHaveLength(0);

      // West's 23:10 on the 14th (11:10 UTC): Kiri has done her 16th? No: she is on 01:10 of the
      // 16th and done there; West is not → "1 of 2 done".
      await tick(kiri, '2026-12-16');
      eveningNow = new Date('2026-12-15T11:10:00Z');
      await evening.run();
      let rows = await eveningRows();
      expect(rows.map((r) => r.userId)).toEqual([west.userId]);
      expect((rows[0].payload as { title: string }).title).toBe(
        '1 of 2 done, your turn',
      );
      // Run again in the same hour: still one.
      await evening.run();
      expect(await eveningRows()).toHaveLength(1);

      // Kiri's 23:10 on the 16th (09:10 UTC on the 16th): past the last day (15th) for her →
      // nothing, though West (21:10 on the 15th, his last day) is done.
      await tick(west, '2026-12-15');
      eveningNow = new Date('2026-12-16T09:10:00Z');
      await evening.run();
      expect(await eveningRows()).toHaveLength(1);

      // West's 23:10 on the 15th (11:10 UTC on the 16th): his last day still sends... but he is
      // done. Kiri (17th) is done? No: she is past the end anyway. So nothing more.
      eveningNow = new Date('2026-12-16T11:10:00Z');
      await evening.run();
      rows = await eveningRows();
      expect(rows).toHaveLength(1);
      // The push carries counts only.
      expect(rowsJson(rows)).not.toContain(DOMAIN);
    });

    it('the evening job on the last day for −12 while +14 is already past it', async () => {
      const kiri = await newUser('Kiri', KIRI, { device: true });
      const west = await newUser('West', MINUS12, { device: true });
      const id = await newCircle(kiri, { startedOn: '2026-11-25' }); // last day 15 Dec
      await addMember(id, west);
      await prisma.circleMember.updateMany({
        where: { circleId: id },
        data: { notifyEvening: true },
      });
      // 11:10 UTC on the 16th: West at 23:10 on the 15th (his last day), Kiri at 01:10 on the 17th.
      await tick(kiri, '2026-12-17');
      eveningNow = new Date('2026-12-16T11:10:00Z');
      await evening.run();
      const rows = await prisma.pushOutbox.findMany({
        where: { kind: 'circleEvening', circleId: id },
      });
      expect(rows.map((r) => r.userId)).toEqual([west.userId]);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('limits under parallel requests', () => {
    it('the 20-circle cap: parallel creates and accepts at 18 → exactly two get in', async () => {
      const me = await newUser('Me');
      // 18 circles already, straight in the database.
      for (let i = 0; i < 18; i++) {
        const c = await prisma.circle.create({
          data: { name: `Filler ${i} ${RUN}`, type: 'GROUP', maxMembers: 12 },
        });
        await prisma.circleMember.create({
          data: { circleId: c.id, userId: me.userId, role: CircleRole.DOER },
        });
      }
      const owners = [await newUser('O1'), await newUser('O2')];
      const codes: string[] = [];
      for (const o of owners) {
        const res = await createCircle(o);
        codes.push(dataOf<Circle>(res).inviteCode!);
      }
      const results = await Promise.all([
        createCircle(me),
        createCircle(me),
        post(me, `/v1/invites/${codes[0]}/accept`, { role: 'doer' }),
        post(me, `/v1/invites/${codes[1]}/accept`, { role: 'supporter' }),
      ]);
      const ok = results.filter((r) => r.status === 201);
      const capped = results.filter(
        (r) => r.status === 409 && codeOf(r) === 'CIRCLE_LIMIT_REACHED',
      );
      expect([ok.length, capped.length]).toEqual([2, 2]);
      expect(
        await prisma.circleMember.count({
          where: { userId: me.userId, leftAt: null },
        }),
      ).toBe(20);
    });

    it('weekly gap limit: parallel covers across two circles (per circle), one passes in each', async () => {
      const today = localToday(LAGOS);
      const helper = await newUser('Helper');
      const [a, b, c] = [
        await newUser('A'),
        await newUser('B'),
        await newUser('C'),
      ];
      const x = await newCircle(helper, { perWeek: 1 });
      const y = await newCircle(helper, { perWeek: 1 });
      await addMember(x, a);
      await addMember(x, c);
      await addMember(y, b);
      const [s1, s2, s3, s4] = [
        await session(helper, today),
        await session(helper, today),
        await session(helper, today),
        await session(helper, today),
      ];
      const results = await Promise.all([
        gap(helper, x, a.userId, s1),
        gap(helper, x, c.userId, s2),
        gap(helper, y, b.userId, s3),
        gap(helper, y, b.userId, s4),
      ]);
      const outcome = (r: request.Response) => `${r.status}:${codeOf(r) ?? ''}`;
      const inX = results.slice(0, 2).map(outcome).sort();
      const inY = results.slice(2).map(outcome).sort();
      expect(inX).toEqual(['201:', '409:GAP_LIMIT_REACHED']);
      expect(inY[0]).toBe('201:');
      expect(['409:GAP_LIMIT_REACHED', '409:MEMBER_ALREADY_COVERED']).toContain(
        inY[1],
      );
      expect(
        await prisma.gapCover.count({ where: { byUserId: helper.userId } }),
      ).toBe(2);
      const list = dataOf<Circle[]>(
        await http().get('/v1/circles').set(auth(helper)).expect(200),
      );
      expect(list.map((cc) => cc.gaps?.leftThisWeek)).toEqual([0, 0]);
    });

    it('daily nudge: eight at once for one pair → one nudge, one inbox item, one push row', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const results = await Promise.all(
        Array.from({ length: 8 }, () => nudge(ada, id, bisi.userId)),
      );
      const statuses = results.map((r) => `${r.status}:${codeOf(r) ?? ''}`);
      expect(statuses.filter((s) => s === '201:')).toHaveLength(1);
      expect(
        statuses.filter((s) => s === '409:NUDGE_ALREADY_SENT'),
      ).toHaveLength(7);
      expect(await prisma.nudge.count({ where: { circleId: id } })).toBe(1);
      expect(
        await prisma.inboxItem.count({ where: { userId: bisi.userId } }),
      ).toBe(1);
      expect(
        await prisma.pushOutbox.count({ where: { userId: bisi.userId } }),
      ).toBe(1);
    });

    it('nudges are rate limited at 30 an hour per user (refused ones count)', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const statuses: number[] = [];
      for (let i = 0; i < 31; i++) {
        statuses.push((await nudge(ada, id, bisi.userId)).status);
      }
      expect(statuses[0]).toBe(201);
      expect(statuses.slice(1, 30).every((s) => s === 409)).toBe(true);
      expect(statuses[30]).toBe(429);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('idempotency on every idempotent Phase 4 route', () => {
    type Route = {
      name: string;
      /** Sends the request as `u` with `key` and `variant` 0 (the body) or 1 (another body). */
      send: (
        u: TestUser,
        key: string,
        variant?: 0 | 1,
      ) => Promise<request.Response>;
      /** Rows the first request made (counted after each step). */
      count: () => Promise<number>;
      /** A second user who may use the same key on this route. */
      other: TestUser;
    };

    async function routes(): Promise<{ owner: TestUser; list: Route[] }> {
      const today = localToday(LAGOS);
      const owner = await newUser('Owner');
      const bisi = await newUser('Bisi');
      const cy = await newUser('Cy');
      const dayo = await newUser('Dayo');
      const joiner = await newUser('Joiner');
      const joiner2 = await newUser('Joiner Two');
      const id = await newCircle(owner, { perWeek: 5 });
      await addMember(id, bisi);
      await addMember(id, cy);
      await addMember(id, dayo);
      const code = (await getCircle(owner, id)).inviteCode!;
      const [s1, s2] = [
        await session(owner, today),
        await session(bisi, today),
      ];
      const t = dataOf<Testimony>(
        await post(dayo, `/v1/circles/${id}/testimonies`, {
          answered: secret('t'),
          text: secret('t text'),
        }),
      );
      const r = dataOf<CircleRequest>(
        await post(dayo, `/v1/circles/${id}/requests`, { text: secret('r') }),
      );
      const base = `/v1/circles/${id}`;
      const list: Route[] = [
        {
          name: 'POST /circles',
          send: (u, key, v = 0) =>
            createCircle(
              u,
              {
                name: `Idem ${v} ${RUN}`,
                type: 'family',
                challenge: null,
              },
              key,
            ),
          count: () =>
            prisma.circle.count({ where: { name: { startsWith: 'Idem ' } } }),
          other: bisi,
        },
        {
          name: 'POST /invites/:code/accept',
          send: (u, key, v = 0) =>
            post(
              u,
              `/v1/invites/${code}/accept`,
              {
                role: v ? 'supporter' : 'doer',
              },
              key,
            ),
          count: () =>
            prisma.circleMember.count({
              where: { circleId: id, leftAt: null },
            }),
          other: joiner2,
        },
        {
          name: 'POST /circles/:id/nudges',
          send: (u, key, v = 0) =>
            post(
              u,
              `${base}/nudges`,
              { memberId: v ? cy.userId : dayo.userId },
              key,
            ),
          count: () => prisma.nudge.count({ where: { circleId: id } }),
          other: bisi,
        },
        {
          name: 'POST /circles/:id/gaps',
          send: (u, key, v = 0) =>
            post(
              u,
              `${base}/gaps`,
              {
                // The owner covers Cy, Bisi (same key) covers Dayo; variant 1 differs.
                memberId: v ? 'me' : u === owner ? cy.userId : dayo.userId,
                sessionId: u === owner ? s1 : s2,
              },
              key,
            ),
          count: () => prisma.gapCover.count({ where: { circleId: id } }),
          other: bisi,
        },
        {
          name: 'POST /circles/:id/testimonies',
          send: (u, key, v = 0) =>
            post(
              u,
              `${base}/testimonies`,
              {
                answered: `Answer ${RUN}`,
                text: v ? `Other ${RUN}` : `Text ${RUN}`,
              },
              key,
            ),
          count: () => prisma.testimony.count({ where: { circleId: id } }),
          other: bisi,
        },
        {
          name: 'POST /circles/:id/testimonies/:tid/amen',
          send: (u, key, v = 0) =>
            post(u, `${base}/testimonies/${t.id}/amen`, v ? { x: 1 } : {}, key),
          count: () =>
            prisma.testimonyAmen.count({ where: { testimonyId: t.id } }),
          other: bisi,
        },
        {
          name: 'POST /circles/:id/requests',
          send: (u, key, v = 0) =>
            post(
              u,
              `${base}/requests`,
              { text: v ? `Other ${RUN}` : `Ask ${RUN}` },
              key,
            ),
          count: () => prisma.circleRequest.count({ where: { circleId: id } }),
          other: bisi,
        },
        {
          name: 'POST /circles/:id/requests/:rid/prayers',
          send: (u, key, v = 0) =>
            post(u, `${base}/requests/${r.id}/prayers`, v ? { x: 1 } : {}, key),
          count: () =>
            prisma.requestPrayer.count({ where: { requestId: r.id } }),
          other: bisi,
        },
      ];
      // The accept route's first caller is someone outside the circle.
      list[1] = { ...list[1], send: list[1].send };
      (list[1] as Route & { first?: TestUser }).first = joiner;
      return { owner, list };
    }

    it('same key + same body → the same answer (replayed, nothing new); another body → 422; another user → their own', async () => {
      const { owner, list } = await routes();
      for (const route of list) {
        const first = (route as Route & { first?: TestUser }).first ?? owner;
        const key = `key-${randomUUID()}`;
        const before = await route.count();
        const a = await route.send(first, key);
        expect({ route: route.name, status: a.status }).toEqual({
          route: route.name,
          status: expect.any(Number) as number,
        });
        expect([200, 201]).toContain(a.status);
        const afterFirst = await route.count();
        expect({ route: route.name, made: afterFirst - before }).toEqual({
          route: route.name,
          made: 1,
        });

        const b = await route.send(first, key);
        expect({
          route: route.name,
          status: b.status,
          body: b.body as unknown,
        }).toEqual({
          route: route.name,
          status: a.status,
          body: a.body as unknown,
        });
        expect(b.headers['idempotent-replayed']).toBe('true');
        expect(await route.count()).toBe(afterFirst);

        const c = await route.send(first, key, 1);
        expect({
          route: route.name,
          code: codeOf(c),
          status: c.status,
        }).toEqual({
          route: route.name,
          code: 'IDEMPOTENCY_KEY_REUSED',
          status: 422,
        });
        expect(await route.count()).toBe(afterFirst);

        // Another member with the very same key: their own request, not a replay.
        const d = await route.send(route.other, key);
        expect(d.headers['idempotent-replayed']).toBeUndefined();
        expect({
          route: route.name,
          ok: [200, 201].includes(d.status),
        }).toEqual({
          route: route.name,
          ok: true,
        });
      }
    });

    it('concurrent first use of one key: one runs, the other waits (409) or replays; one row', async () => {
      const ada = await newUser('Ada');
      const key = `race-${randomUUID()}`;
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          createCircle(
            ada,
            { name: `Race ${RUN}`, type: 'family', challenge: null },
            key,
          ),
        ),
      );
      for (const r of results) {
        expect([201, 409]).toContain(r.status);
        if (r.status === 409) expect(codeOf(r)).toBe('REQUEST_IN_PROGRESS');
      }
      expect(results.filter((r) => r.status === 201).length).toBeGreaterThan(0);
      expect(
        await prisma.circle.count({ where: { name: `Race ${RUN}` } }),
      ).toBe(1);
    });

    it('a leaver replaying an earlier key on a member route gets 404, not the kept answer', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const key = `leave-${randomUUID()}`;
      expect((await nudge(bisi, id, ada.userId, key)).status).toBe(201);
      await http()
        .delete(`/v1/circles/${id}/members/me`)
        .set(auth(bisi))
        .expect(204);
      const replay = await nudge(bisi, id, ada.userId, key);
      expect([replay.status, codeOf(replay)]).toEqual([
        404,
        'CIRCLE_NOT_FOUND',
      ]);
    });

    it('the same key on the same route with a trailing slash or another letter case replays (no second circle)', async () => {
      const ada = await newUser('Ada');
      const key = `slash-${randomUUID()}`;
      const body = { name: `Slash ${RUN}`, type: 'family', challenge: null };
      const a = await createCircle(ada, body, key, '/v1/circles');
      const b = await createCircle(ada, body, key, '/v1/circles/');
      const c = await createCircle(ada, body, key, '/v1/Circles');
      expect(a.status).toBe(201);
      // Express routes all three to POST /circles; the key's scope is the matched route
      // (pattern + params), not the raw path, so each retry is recognised.
      for (const r of [b, c]) {
        expect(r.status).toBe(201);
        expect(r.headers['idempotent-replayed']).toBe('true');
        expect(dataOf<Circle>(r).id).toBe(dataOf<Circle>(a).id);
      }
      expect(
        await prisma.circle.count({ where: { name: `Slash ${RUN}` } }),
      ).toBe(1);
    });

    it('a member route with a trailing slash shares the key; another circle doesn’t', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const one = await newCircle(ada);
      const two = await newCircle(ada);
      await addMember(one, bisi);
      await addMember(two, bisi);
      const key = `slash-n-${randomUUID()}`;
      const first = await http()
        .post(`/v1/circles/${one}/nudges`)
        .set(auth(ada))
        .set('Idempotency-Key', key)
        .send({ memberId: bisi.userId });
      expect(first.status).toBe(201);
      const again = await http()
        .post(`/v1/circles/${one}/nudges/`)
        .set(auth(ada))
        .set('Idempotency-Key', key)
        .send({ memberId: bisi.userId });
      expect(again.status).toBe(201);
      expect(again.headers['idempotent-replayed']).toBe('true');
      const other = await http()
        .post(`/v1/circles/${two}/nudges`)
        .set(auth(ada))
        .set('Idempotency-Key', key)
        .send({ memberId: bisi.userId });
      expect(other.status).toBe(201);
      expect(other.headers['idempotent-replayed']).toBeUndefined();
      expect(
        await prisma.nudge.count({ where: { fromUserId: ada.userId } }),
      ).toBe(2);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('privacy', () => {
    it('an outsider and a leaver get 404 CIRCLE_NOT_FOUND on every circle route', async () => {
      const today = localToday(LAGOS);
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const eve = await newUser('Eve');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const t = dataOf<Testimony>(
        await post(ada, `/v1/circles/${id}/testimonies`, {
          answered: secret('a'),
          text: secret('b'),
        }),
      );
      const r = dataOf<CircleRequest>(
        await post(ada, `/v1/circles/${id}/requests`, { text: secret('c') }),
      );
      const s = await session(eve, today);
      const base = `/v1/circles/${id}`;
      const routes: [string, string, object?][] = [
        ['get', base],
        ['patch', base, { name: 'Taken over' }],
        ['delete', base],
        ['patch', `${base}/me/notifications`, { evening: true }],
        ['post', `${base}/invite`, {}],
        ['patch', `${base}/members/${ada.userId}`, { role: 'supporter' }],
        ['delete', `${base}/members/${ada.userId}`],
        ['delete', `${base}/members/me`],
        ['post', `${base}/nudges`, { memberId: ada.userId }],
        ['post', `${base}/gaps`, { memberId: ada.userId, sessionId: s }],
        ['get', `${base}/testimonies`],
        ['post', `${base}/testimonies`, { answered: 'x', text: 'y' }],
        ['delete', `${base}/testimonies/${t.id}`],
        ['post', `${base}/testimonies/${t.id}/amen`, {}],
        ['delete', `${base}/testimonies/${t.id}/amen`],
        ['get', `${base}/requests`],
        ['post', `${base}/requests`, { text: 'z' }],
        ['post', `${base}/requests/${r.id}/answer`, {}],
        ['post', `${base}/requests/${r.id}/prayers`, {}],
        ['delete', `${base}/requests/${r.id}`],
      ];
      const check = async (u: TestUser, who: string) => {
        for (const [method, path, body] of routes) {
          const req = (
            http() as unknown as Record<string, (p: string) => request.Test>
          )
            [method](path)
            .set(auth(u))
            .set('Idempotency-Key', randomUUID());
          const res = keep(await (body ? req.send(body) : req));
          expect({
            who,
            method,
            path,
            status: res.status,
            code: codeOf(res),
          }).toEqual({
            who,
            method,
            path,
            status: 404,
            code: 'CIRCLE_NOT_FOUND',
          });
          expect(JSON.stringify(res.body)).not.toContain(
            SECRETS[SECRETS.length - 1],
          );
        }
      };
      await check(eve, 'outsider');
      await http().delete(`${base}/members/me`).set(auth(bisi)).expect(204);
      await check(bisi, 'leaver');
      // Nothing changed.
      const view = await getCircle(ada, id);
      expect(view.name).toBe(`Help circle ${RUN}`);
      expect(view.testimonies).toHaveLength(1);
      expect(view.requests).toHaveLength(1);
    });

    it('pointId only ever reaches its author: lists, the circle, Amen / prayer answers, replays', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const tKey = randomUUID();
      const t = await post(
        ada,
        `/v1/circles/${id}/testimonies`,
        {
          answered: secret('pa'),
          text: secret('pt'),
          pointId: 'ada-secret-point',
        },
        tKey,
      );
      expect(dataOf<Testimony>(t).pointId).toBe('ada-secret-point');
      const r = await post(ada, `/v1/circles/${id}/requests`, {
        text: secret('pr'),
        pointId: 'ada-secret-point-2',
      });
      expect(dataOf<CircleRequest>(r).pointId).toBe('ada-secret-point-2');

      const seenByBisi = [
        await http().get(`/v1/circles/${id}`).set(auth(bisi)).then(keep),
        await http().get('/v1/circles').set(auth(bisi)).then(keep),
        await http()
          .get(`/v1/circles/${id}/testimonies`)
          .set(auth(bisi))
          .then(keep),
        await http()
          .get(`/v1/circles/${id}/requests`)
          .set(auth(bisi))
          .then(keep),
        await post(
          bisi,
          `/v1/circles/${id}/testimonies/${dataOf<Testimony>(t).id}/amen`,
          {},
        ),
        await post(
          bisi,
          `/v1/circles/${id}/requests/${dataOf<CircleRequest>(r).id}/prayers`,
          {},
        ),
        await nudge(bisi, id, ada.userId),
      ];
      for (const res of seenByBisi) {
        expect(res.status).toBeLessThan(300);
        expect(JSON.stringify(res.body)).not.toContain('ada-secret-point');
      }
      // Bisi's inbox (Ada's posts) and Ada's (Bisi's Amen / prayer) carry no point ids or text.
      const rows = rowsJson([
        ...(await inboxOf(bisi)),
        ...(await inboxOf(ada)),
        ...(await outboxOf(bisi)),
        ...(await outboxOf(ada)),
      ]);
      expect(rows).not.toContain('ada-secret-point');
      for (const s of SECRETS) expect(rows).not.toContain(s);
      // Ada still sees them on her own views.
      const mine = await getCircle(ada, id);
      expect(mine.testimonies[0].pointId).toBe('ada-secret-point');
      expect(mine.requests[0].pointId).toBe('ada-secret-point-2');
      const pages = [
        dataOf<TestimonyPage>(
          await http().get(`/v1/circles/${id}/testimonies`).set(auth(ada)),
        ).items[0].pointId,
        dataOf<CircleRequestPage>(
          await http().get(`/v1/circles/${id}/requests`).set(auth(ada)),
        ).items[0].pointId,
      ];
      expect(pages).toEqual(['ada-secret-point', 'ada-secret-point-2']);
    });

    it('Redis (board cache, idempotency records) holds no private text, no emails', async () => {
      const today = localToday(LAGOS);
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      await syncPush(ada, [
        sessionChange(randomUUID(), today, 15, secret('redis note')),
      ]);
      await post(ada, `/v1/circles/${id}/testimonies`, {
        answered: secret('redis answered'),
        text: secret('redis testimony'),
      });
      await post(bisi, `/v1/circles/${id}/requests`, {
        text: secret('redis request'),
      });
      await getCircle(ada, id); // fills the board cache
      const dump = await redisDump();
      expect(dump).toContain(`board:${id}`);
      expect(dump).toMatch(/idempotency:/);
      for (const s of SECRETS) expect(dump).not.toContain(s);
      expect(dump).not.toContain(ada.email);
      expect(dump).not.toContain(bisi.email);
    });

    it('no log line carries private text or an email (after everything above)', () => {
      const logs = logLines.join('\n');
      expect(logs.length).toBeGreaterThan(0);
      for (const s of SECRETS) expect(logs).not.toContain(s);
      expect(logs).not.toContain(DOMAIN);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('push pipeline', () => {
    it('"I prayed" is batched for 15 minutes; a prayer after the send starts a new push', async () => {
      const asker = await newUser('Asker', LAGOS, { device: true });
      const ps = [
        await newUser('Ada'),
        await newUser('Bisi'),
        await newUser('Cy'),
        await newUser('Dayo'),
      ];
      const id = await newCircle(asker);
      for (const p of ps) await addMember(id, p);
      const r = dataOf<CircleRequest>(
        await post(asker, `/v1/circles/${id}/requests`, {
          text: secret('batch'),
        }),
      );
      const pray = (u: TestUser) =>
        post(u, `/v1/circles/${id}/requests/${r.id}/prayers`, {});
      // Three at once: one row, three names.
      const results = await Promise.all(ps.slice(0, 3).map(pray));
      expect(results.map((x) => x.status)).toEqual([200, 200, 200]);
      let rows = (await outboxOf(asker)).filter(
        (o) => o.kind === 'requestPrayed',
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].batchCount).toBe(3);
      expect((rows[0].payload as { title: string }).title).toMatch(
        / and 2 others prayed for your request$/,
      );
      // The asker praying for their own request tells nobody.
      expect((await pray(asker)).status).toBe(200);
      expect(
        rows[0].sendAfter.getTime() - rows[0].createdAt.getTime(),
      ).toBeGreaterThanOrEqual(15 * MIN - 1000);

      await sender.sendDue(new Date(Date.now() + 14 * MIN));
      expect(fake.sent).toHaveLength(0);
      await sender.sendDue(new Date(Date.now() + 16 * MIN));
      expect(fake.sent.map((m) => m.to)).toEqual([asker.token]);
      // One inbox item for the three.
      expect(
        (await inboxOf(asker)).filter((i) => i.title.includes('prayed for')),
      ).toHaveLength(1);

      // Dayo prays after the send: a new window, a new item.
      expect((await pray(ps[3])).status).toBe(200);
      rows = (await outboxOf(asker)).filter((o) => o.kind === 'requestPrayed');
      expect(rows.map((x) => [x.status, x.batchCount])).toEqual([
        ['SENT', 3],
        ['PENDING', 1],
      ]);
      expect((rows[1].payload as { title: string }).title).toBe(
        'Dayo prayed for your request',
      );
    });

    it('switches at send time: Circle activity off → SKIPPED; the circle’s nudge switch off → SKIPPED', async () => {
      const ada = await newUser('Ada', LAGOS, { device: true });
      const bisi = await newUser('Bisi', LAGOS, { device: true });
      const cy = await newUser('Cy', LAGOS, { device: true });
      const id = await newCircle(ada);
      await addMember(id, bisi);
      await addMember(id, cy);
      await prisma.preferences.update({
        where: { userId: bisi.userId },
        data: { notifyCircles: false },
      });
      const off = await http()
        .patch(`/v1/circles/${id}/me/notifications`)
        .set(auth(cy))
        .send({ nudges: false })
        .then(keep);
      expect(dataOf<{ nudges: boolean }>(off).nudges).toBe(false);
      expect((await nudge(ada, id, bisi.userId)).status).toBe(201);
      expect((await nudge(ada, id, cy.userId)).status).toBe(201);
      await sender.sendDue(new Date(Date.now() + 1000));
      expect(fake.sent).toHaveLength(0);
      expect((await outboxOf(bisi)).map((o) => [o.status, o.error])).toEqual([
        ['SKIPPED', 'SWITCHED_OFF'],
      ]);
      expect((await outboxOf(cy)).map((o) => [o.status, o.error])).toEqual([
        ['SKIPPED', 'CIRCLE_SWITCHED_OFF'],
      ]);
      // The inbox still shows both.
      expect(await inboxOf(bisi)).toHaveLength(1);
      expect(await inboxOf(cy)).toHaveLength(1);
    });

    it('a dead token is removed; the next push finds no device', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi', LAGOS, { device: true });
      const id = await newCircle(ada);
      await addMember(id, bisi);
      fake.ticketFor = () => ({
        status: 'error',
        error: 'DeviceNotRegistered',
        retryable: false,
      });
      expect((await nudge(ada, id, bisi.userId)).status).toBe(201);
      await sender.sendDue(new Date(Date.now() + 1000));
      expect(
        await prisma.pushToken.count({ where: { userId: bisi.userId } }),
      ).toBe(0);
      expect((await outboxOf(bisi))[0]).toMatchObject({
        status: 'SKIPPED',
        error: 'NO_DEVICE',
      });
    });

    it('a token moved to another user (resold phone): pushes follow it; sign-out of the old owner doesn’t remove it', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const cy = await newUser('Cy');
      const id = await newCircle(cy);
      await addMember(id, ada);
      await addMember(id, bisi);
      const token = nextToken();
      const register = (u: TestUser) =>
        http()
          .post('/v1/me/push-token')
          .set(auth(u))
          .send({ token, platform: 'android' })
          .then(keep);
      expect((await register(ada)).status).toBe(204);
      expect((await register(bisi)).status).toBe(204);
      expect(
        (await prisma.pushToken.findUniqueOrThrow({ where: { token } })).userId,
      ).toBe(bisi.userId);

      expect((await nudge(cy, id, ada.userId)).status).toBe(201);
      expect((await nudge(cy, id, bisi.userId)).status).toBe(201);
      await sender.sendDue(new Date(Date.now() + 1000));
      // Only Bisi's push went to the phone; Ada has no device now.
      expect(fake.sent.map((m) => [m.to, m.title])).toEqual([
        [token, 'Cy nudged you'],
      ]);
      expect((await outboxOf(ada))[0]).toMatchObject({
        status: 'SKIPPED',
        error: 'NO_DEVICE',
      });

      // Ada signs out of the session that once registered it: Bisi keeps it.
      await http()
        .post('/v1/auth/sign-out')
        .set(auth(ada))
        .send({})
        .expect(204);
      expect(await prisma.pushToken.count({ where: { token } })).toBe(1);
      // Bisi signs out: gone.
      await http()
        .post('/v1/auth/sign-out')
        .set(auth(bisi))
        .send({})
        .expect(204);
      expect(await prisma.pushToken.count({ where: { token } })).toBe(0);
    });

    it('a stale DeviceNotRegistered receipt keeps a token registered again after the send; a token not seen since is deleted', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      const token = nextToken();
      await http()
        .post('/v1/me/push-token')
        .set(auth(bisi))
        .send({ token, platform: 'ios' })
        .expect(204);
      expect((await nudge(ada, id, bisi.userId)).status).toBe(201);
      const sentAt = new Date(Date.now() + 1000);
      await sender.sendDue(sentAt);
      expect(fake.sent).toHaveLength(1);

      // The phone (reinstalled) registers the same token again after the send, so it is live.
      await prisma.pushToken.update({
        where: { token },
        data: { lastSeenAt: new Date(sentAt.getTime() + 5 * MIN) },
      });
      // Expo's receipt for the old send says the device was not registered.
      const [ticketId] = [...fake.sent.keys()].map(
        (n) => `ticket-${RUN}-${n + 1}`,
      );
      fake.receipts.set(ticketId, {
        status: 'error',
        error: 'DeviceNotRegistered',
      });
      await sender.checkReceipts(
        new Date(sentAt.getTime() + RECEIPT_DELAY_MS + MIN),
      );
      // Kept: seen after the send, so the receipt is about an older registration.
      expect(await prisma.pushToken.count({ where: { token } })).toBe(1);

      // The same with a token nobody registered again: the receipt deletes it.
      const before = fake.sent.length;
      expect((await nudge(bisi, id, ada.userId)).status).toBe(201);
      const sentAt2 = new Date(Date.now() + 1000);
      const adaToken = nextToken();
      await prisma.pushToken.create({
        data: {
          userId: ada.userId,
          token: adaToken,
          platform: Platform.IOS,
          lastSeenAt: new Date(sentAt2.getTime() - MIN),
        },
      });
      await sender.sendDue(sentAt2);
      expect(fake.sent).toHaveLength(before + 1);
      fake.receipts.set(`ticket-${RUN}-${before + 1}`, {
        status: 'error',
        error: 'DeviceNotRegistered',
      });
      await sender.checkReceipts(
        new Date(sentAt2.getTime() + RECEIPT_DELAY_MS + MIN),
      );
      expect(await prisma.pushToken.count({ where: { token: adaToken } })).toBe(
        0,
      );
      expect(await prisma.pushToken.count({ where: { token } })).toBe(1);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('board cache across blocks', () => {
    it('a renamed member, a role change and a removal show at once (not after the 60 s cache)', async () => {
      const today = localToday(LAGOS);
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const cy = await newUser('Cy');
      const id = await newCircle(ada);
      await addMember(id, bisi);
      await addMember(id, cy);
      const s = await session(bisi, today);
      expect((await gap(bisi, id, cy.userId, s)).status).toBe(201);
      expect(memberOf(await getCircle(ada, id), cy).detail).toBe(
        'Covered by Bisi',
      );

      // Bisi becomes a supporter (route) → board is recomputed.
      await http()
        .patch(`/v1/circles/${id}/members/me`)
        .set(auth(bisi))
        .send({ role: 'supporter' })
        .expect(200);
      expect(memberOf(await getCircle(ada, id), bisi).detail).toBe('Cheering');

      // Ada removes Cy → gone from the board at once.
      await http()
        .delete(`/v1/circles/${id}/members/${cy.userId}`)
        .set(auth(ada))
        .expect(204);
      const view = await getCircle(ada, id);
      expect(view.members.map((m) => m.id)).toEqual([ada.userId, bisi.userId]);
      // Cy was told, with no push (inbox only).
      expect(
        (await outboxOf(cy)).filter((o) => o.kind === 'memberRemoved'),
      ).toEqual([]);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('plans across 4.0a / 4.1a', () => {
    it('/plans/mine: a hidden plan left on one phone and restarted on another; ETags follow', async () => {
      const plans = dataOf<{ id: string }[]>(
        await http().get('/v1/plans').expect(200),
      );
      expect(plans.length).toBeGreaterThan(0);
      const plan = plans[0].id;
      const ada = await newUser('Ada');
      const t = (offsetMin: number) =>
        new Date(Date.now() + offsetMin * MIN).toISOString();
      const start = (at: string) => ({
        type: 'planProgress',
        op: 'upsert',
        data: {
          planId: plan,
          startedAt: at,
          done: [1],
          active: true,
          updatedAt: at,
        },
      });
      const leave = (at: string) => ({
        type: 'planProgress',
        op: 'delete',
        data: { planId: plan, updatedAt: at },
      });
      const mine = (etag?: string) => {
        const req = http().get('/v1/plans/mine').set(auth(ada));
        return etag ? req.set('If-None-Match', etag) : req;
      };
      expect(
        dataOf<PushResult>(await syncPush(ada, [start(t(-30))])).rejected,
      ).toEqual([]);
      const on = await mine().expect(200);
      expect(dataOf<{ id: string }[]>(on).map((p) => p.id)).toEqual([plan]);
      expect((await mine(on.headers.etag)).status).toBe(304);

      expect(
        dataOf<PushResult>(await syncPush(ada, [leave(t(-20))])).rejected,
      ).toEqual([]);
      const off = await mine(on.headers.etag);
      expect(off.status).toBe(200);
      expect(dataOf<unknown[]>(off)).toEqual([]);
      expect(off.headers.etag).not.toBe(on.headers.etag);

      // An older start from the other phone doesn't bring it back; a newer one does.
      await syncPush(ada, [start(t(-25))]);
      expect(dataOf<unknown[]>(await mine().expect(200))).toEqual([]);
      await syncPush(ada, [start(t(-10))]);
      const back = await mine(off.headers.etag);
      expect(back.status).toBe(200);
      expect(back.headers.etag).toBe(on.headers.etag);
      // A plan nobody is on is unknown to sync.
      const unknown = await syncPush(ada, [
        {
          type: 'planProgress',
          op: 'delete',
          data: { planId: `nope-${RUN}`, updatedAt: t(-1) },
        },
      ]);
      expect(dataOf<PushResult>(unknown).rejected[0]).toMatchObject({
        reason: 'UNKNOWN_PLAN',
      });
      expect(addDays(localToday(LAGOS), 0)).toBe(localToday(LAGOS));
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('removal renews the invite code (Phase 4 fix C)', () => {
    it('a removed member can’t rejoin with the old code; the new code works and every member sees it', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const cy = await newUser('Cy');
      const dee = await newUser('Dee');
      const id = await newCircle(ada);
      const oldCode = (await getCircle(ada, id)).inviteCode!;
      expect(oldCode).toMatch(/^LAMBA-/);
      for (const u of [bisi, cy]) {
        const res = await post(u, `/v1/invites/${oldCode}/accept`, {
          role: 'doer',
        });
        expect(res.status).toBe(201);
      }

      // Leaving on your own keeps the code.
      await http()
        .delete(`/v1/circles/${id}/members/me`)
        .set(auth(cy))
        .expect(204);
      expect((await getCircle(ada, id)).inviteCode).toBe(oldCode);

      // Ada removes Bisi: the code is renewed under the same lock.
      await http()
        .delete(`/v1/circles/${id}/members/${bisi.userId}`)
        .set(auth(ada))
        .expect(204);
      const newCode = (await getCircle(ada, id)).inviteCode!;
      expect(newCode).toMatch(/^LAMBA-/);
      expect(newCode).not.toBe(oldCode);
      const invites = await prisma.circleInvite.findMany({
        where: { circleId: id, revokedAt: null },
      });
      expect(invites.map((i) => i.code)).toEqual([newCode]);

      // Bisi's old code is dead, for the look-up and the accept.
      const look = await http().get(`/v1/invites/${oldCode}`).set(auth(bisi));
      expect([look.status, codeOf(look)]).toEqual([404, 'INVITE_INVALID']);
      const back = await post(bisi, `/v1/invites/${oldCode}/accept`, {
        role: 'doer',
      });
      expect([back.status, codeOf(back)]).toEqual([404, 'INVITE_INVALID']);
      expect(
        await prisma.circleMember.count({
          where: { circleId: id, userId: bisi.userId, leftAt: null },
        }),
      ).toBe(0);
      // Her inbox says she can come back with a new code, which is now true.
      const removed = (await inboxOf(bisi)).at(-1)!;
      expect(removed.body).toBe(
        'You can join again if someone sends you a new code.',
      );

      // The new code works for others (and for Bisi, once someone sends it to her).
      const dees = await post(dee, `/v1/invites/${newCode}/accept`, {
        role: 'supporter',
      });
      expect(dees.status).toBe(201);
      // Every remaining member sees the new code.
      for (const u of [ada, dee]) {
        expect((await getCircle(u, id)).inviteCode).toBe(newCode);
      }
      const again = await post(bisi, `/v1/invites/${newCode}/accept`, {
        role: 'doer',
      });
      expect(again.status).toBe(201);
    });
  });
});
