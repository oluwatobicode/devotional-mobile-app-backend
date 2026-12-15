import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { Options as PinoHttpOptions } from 'pino-http';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import {
  addDays,
  localDateFromDb,
  localDateToDb,
  localToday,
} from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import { loggerConfig } from '../src/config/logger.config';
import { CircleBadge, CircleRole } from '../src/generated/prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import { PushSenderService } from '../src/modules/notifications/push-sender.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type {
  Circle,
  CircleRequest,
  CircleRequestPage,
  InvitePreview,
  Testimony,
  TestimonyPage,
} from '../src/types/circle.types';

/**
 * Block 4.8: the testimony wall and circle prayer requests, against the real database and
 * Redis. Every log line (pino, every level) is captured into memory, so the last test can
 * check that no text shared here ever reached a log, an inbox item or a push.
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

const DOMAIN = '@wall-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);
const MIN = 60_000;

/** Every distinctive text this file shares; none may appear in a raw row, log or notification. */
const SECRETS: string[] = [];
const secret = (what: string) => {
  const text = `${what} zq${RUN}x${SECRETS.length}`;
  SECRETS.push(text);
  return text;
};

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

/** Stands in for Expo: records every message. */
class FakePushProvider extends PushProvider {
  sent: PushMessage[] = [];
  send(messages: PushMessage[]): Promise<PushTicket[]> {
    return Promise.resolve(
      messages.map((m) => {
        this.sent.push(m);
        return { status: 'ok', id: `ticket-${this.sent.length}` } as const;
      }),
    );
  }
  getReceipts(): Promise<Map<string, PushReceipt>> {
    return Promise.resolve(new Map<string, PushReceipt>());
  }
}

type TestUser = { userId: string; access: string; name: string };

describe('Testimonies and requests (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sender: PushSenderService;
  const fake = new FakePushProvider();
  let counter = 0;
  let tokens = 0;

  const http = () => request(app.getHttpServer());
  const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.access}` });
  const base = (circleId: string) => `/v1/circles/${circleId}`;

  async function newUser(
    name: string,
    timezone = 'Africa/Lagos',
  ): Promise<TestUser> {
    const user = await prisma.user.create({
      data: {
        ...newUserData(app.get(CryptoService), {
          email: `u-${++counter}-${RUN}${DOMAIN}`,
          name,
          passwordHash: await hashPassword(PASSWORD),
        }),
        timezone,
      },
    });
    // "Circle activity" on, and a phone, so pushes are really sent.
    await prisma.preferences.update({
      where: { userId: user.id },
      data: { notifyCircles: true },
    });
    await prisma.pushToken.create({
      data: {
        userId: user.id,
        token: `ExponentPushToken[${RUN}-${++tokens}]`,
        platform: 'IOS',
      },
    });
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { userId: user.id, access: session.accessToken, name };
  }

  /** A family circle: owner, an admin, two plain members, and someone outside it. */
  async function familyCircle() {
    const [owner, admin, bisi, tobi, outsider] = await Promise.all([
      newUser('Tunde'),
      newUser('Mummy'),
      newUser('Bisi'),
      newUser('Tobi'),
      newUser('Stranger'),
    ]);
    const res = await http()
      .post('/v1/circles')
      .set(auth(owner))
      .set('Idempotency-Key', randomUUID())
      .send({
        name: `Adeyemi ${RUN}`.slice(0, 40),
        type: 'family',
        challenge: null,
      });
    expect(res.status).toBe(201);
    const circle = dataOf<Circle>(res);
    const add = (u: TestUser, badge: CircleBadge | null = null) =>
      prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: u.userId,
          badge,
          role: CircleRole.DOER,
        },
      });
    await add(admin, CircleBadge.ADMIN);
    await add(bisi);
    await add(tobi);
    return { owner, admin, bisi, tobi, outsider, circle };
  }

  const postTestimony = (
    u: TestUser,
    circleId: string,
    body: object,
    key: string | null = randomUUID(),
  ) => {
    const req = http()
      .post(`${base(circleId)}/testimonies`)
      .set(auth(u));
    if (key) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const postRequest = (
    u: TestUser,
    circleId: string,
    body: object,
    key: string | null = randomUUID(),
  ) => {
    const req = http()
      .post(`${base(circleId)}/requests`)
      .set(auth(u));
    if (key) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const amen = (u: TestUser, circleId: string, id: string) =>
    http()
      .post(`${base(circleId)}/testimonies/${id}/amen`)
      .set(auth(u))
      .set('Idempotency-Key', randomUUID());
  const unAmen = (u: TestUser, circleId: string, id: string) =>
    http()
      .delete(`${base(circleId)}/testimonies/${id}/amen`)
      .set(auth(u));
  const pray = (u: TestUser, circleId: string, id: string) =>
    http()
      .post(`${base(circleId)}/requests/${id}/prayers`)
      .set(auth(u))
      .set('Idempotency-Key', randomUUID());
  const testimonies = (u: TestUser, circleId: string, query = '') =>
    http()
      .get(`${base(circleId)}/testimonies${query}`)
      .set(auth(u));
  const requests = (u: TestUser, circleId: string, query = '') =>
    http()
      .get(`${base(circleId)}/requests${query}`)
      .set(auth(u));

  async function shareTestimony(
    u: TestUser,
    circleId: string,
    extra: object = {},
  ): Promise<Testimony> {
    const res = await postTestimony(u, circleId, {
      answered: secret('Healing for Grandma'),
      text: secret('Grandma came home today'),
      ...extra,
    });
    expect(res.status).toBe(201);
    return dataOf<Testimony>(res);
  }
  async function ask(
    u: TestUser,
    circleId: string,
    extra: object = {},
  ): Promise<CircleRequest> {
    const res = await postRequest(u, circleId, {
      text: secret('Please pray for my exams'),
      ...extra,
    });
    expect(res.status).toBe(201);
    return dataOf<CircleRequest>(res);
  }

  const cleanUsers = async () => {
    await prisma.circle.deleteMany({
      where: { members: { some: { user: { email: { endsWith: DOMAIN } } } } },
    });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, PushSenderModule],
    })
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
    await cleanUsers();
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  describe('testimony wall', () => {
    it('shares a testimony; members read it, the database holds only ciphertext', async () => {
      const { owner, bisi, circle } = await familyCircle();
      const answered = secret('Visa approved');
      const text = secret('Thank You Lord for the visa');
      const res = await postTestimony(bisi, circle.id, {
        answered: `  ${answered} `,
        text,
        pointId: 'p-1',
      });
      expect(res.status).toBe(201);
      const mine = dataOf<Testimony>(res);
      expect(mine).toEqual({
        id: expect.any(String) as string,
        memberId: bisi.userId,
        date: expect.any(String) as string,
        answered,
        text,
        amens: 0,
        saidAmen: false,
        pointId: 'p-1',
      });

      const page = dataOf<TestimonyPage>(await testimonies(owner, circle.id));
      expect(page.nextCursor).toBeNull();
      // Another member sees the words, but not the author's prayer point id.
      expect(page.items).toEqual([{ ...mine, pointId: undefined }]);
      expect(page.items[0]).not.toHaveProperty('pointId');

      const [raw] = await prisma.$queryRaw<
        { answeredEnc: Buffer; textEnc: Buffer }[]
      >`SELECT "answeredEnc", "textEnc" FROM "Testimony" WHERE id = ${mine.id}`;
      for (const value of [raw.answeredEnc, raw.textEnc]) {
        const asText = Buffer.from(value).toString('latin1');
        expect(asText).not.toContain(answered);
        expect(asText).not.toContain(text);
        expect(asText).not.toContain('Visa');
      }
    });

    it('the same pointId updates the author’s testimony; another author’s same id is their own', async () => {
      const { owner, bisi, tobi, circle } = await familyCircle();
      const first = await shareTestimony(bisi, circle.id, { pointId: 'p-7' });
      await amen(owner, circle.id, first.id).expect(200);

      const newText = secret('Even better than we asked');
      const again = await postTestimony(bisi, circle.id, {
        answered: 'Healing for Grandma',
        text: newText,
        pointId: 'p-7',
      });
      expect(again.status).toBe(200);
      expect(dataOf<Testimony>(again)).toMatchObject({
        id: first.id,
        date: first.date,
        text: newText,
        amens: 1,
      });

      const tobis = await shareTestimony(tobi, circle.id, { pointId: 'p-7' });
      expect(tobis.id).not.toBe(first.id);
      expect(
        await prisma.testimony.count({ where: { circleId: circle.id } }),
      ).toBe(2);
    });

    it('Amen once per member, and taken back', async () => {
      const { owner, admin, bisi, circle } = await familyCircle();
      const t = await shareTestimony(bisi, circle.id);

      for (let i = 0; i < 2; i++) {
        const res = await amen(owner, circle.id, t.id);
        expect(res.status).toBe(200);
        expect(dataOf<Testimony>(res)).toMatchObject({
          amens: 1,
          saidAmen: true,
        });
      }
      expect(
        dataOf<Testimony>(await amen(admin, circle.id, t.id)),
      ).toMatchObject({ amens: 2, saidAmen: true });
      // Bisi sees two amens, and that she hasn't said one.
      const page = dataOf<TestimonyPage>(await testimonies(bisi, circle.id));
      expect(page.items[0]).toMatchObject({ amens: 2, saidAmen: false });

      for (let i = 0; i < 2; i++) {
        const res = await unAmen(owner, circle.id, t.id);
        expect(res.status).toBe(200);
        expect(dataOf<Testimony>(res)).toMatchObject({
          amens: 1,
          saidAmen: false,
        });
      }

      // The same Idempotency-Key replays; none is a 400.
      const key = randomUUID();
      const a = await http()
        .post(`${base(circle.id)}/testimonies/${t.id}/amen`)
        .set(auth(bisi))
        .set('Idempotency-Key', key);
      const b = await http()
        .post(`${base(circle.id)}/testimonies/${t.id}/amen`)
        .set(auth(bisi))
        .set('Idempotency-Key', key);
      expect(b.headers['idempotent-replayed']).toBe('true');
      expect(b.body).toEqual(a.body);
      const noKey = await http()
        .post(`${base(circle.id)}/testimonies/${t.id}/amen`)
        .set(auth(bisi));
      expect(errorOf(noKey).code).toBe('IDEMPOTENCY_KEY_INVALID');
    });

    it('the same Idempotency-Key creates one testimony', async () => {
      const { bisi, circle } = await familyCircle();
      const key = randomUUID();
      const body = { answered: 'Exams', text: secret('I passed') };
      const a = await postTestimony(bisi, circle.id, body, key);
      const b = await postTestimony(bisi, circle.id, body, key);
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(dataOf<Testimony>(b).id).toBe(dataOf<Testimony>(a).id);
      expect(
        await prisma.testimony.count({ where: { circleId: circle.id } }),
      ).toBe(1);
    });

    it('delete: the author, the owner or an admin; nobody else', async () => {
      const { owner, admin, bisi, tobi, circle } = await familyCircle();
      const [t1, t2, t3] = [
        await shareTestimony(bisi, circle.id),
        await shareTestimony(bisi, circle.id),
        await shareTestimony(bisi, circle.id),
      ];
      const del = (u: TestUser, id: string) =>
        http()
          .delete(`${base(circle.id)}/testimonies/${id}`)
          .set(auth(u));

      const denied = await del(tobi, t1.id);
      expect(denied.status).toBe(403);
      expect(errorOf(denied).code).toBe('REMOVE_NOT_ALLOWED');

      await del(bisi, t1.id).expect(204);
      await del(admin, t2.id).expect(204);
      await del(owner, t3.id).expect(204);
      const gone = await del(bisi, t1.id);
      expect(gone.status).toBe(404);
      expect(errorOf(gone).code).toBe('TESTIMONY_NOT_FOUND');
      await del(bisi, 'not-a-uuid').expect(404);
      expect(
        await prisma.testimony.count({ where: { circleId: circle.id } }),
      ).toBe(0);
    });

    it('a new testimony tells the others "God answered!"; an update tells nobody', async () => {
      const { owner, admin, bisi, tobi, circle } = await familyCircle();
      await shareTestimony(bisi, circle.id, { pointId: 'p-9' });
      const items = await prisma.inboxItem.findMany({
        where: {
          userId: { in: [owner, admin, bisi, tobi].map((u) => u.userId) },
          href: `/circles/${circle.id}/testimonies`,
        },
      });
      expect(items.map((i) => i.userId).sort()).toEqual(
        [owner, admin, tobi].map((u) => u.userId).sort(),
      );
      expect(items[0]).toMatchObject({
        title: 'God answered!',
        body: `Bisi shared an answered prayer in ${circle.name}.`,
      });

      await postTestimony(bisi, circle.id, {
        answered: 'Again',
        text: secret('updated'),
        pointId: 'p-9',
      }).expect(200);
      expect(
        await prisma.inboxItem.count({
          where: { href: `/circles/${circle.id}/testimonies` },
        }),
      ).toBe(3);
    });

    it('validation: the app’s limits, and errors never repeat the text', async () => {
      const { bisi, circle } = await familyCircle();
      const long = secret('x'.repeat(61));
      const tooLong = await postTestimony(bisi, circle.id, {
        answered: long,
        text: 'ok',
      });
      expect(tooLong.status).toBe(400);
      expect(errorOf(tooLong).code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(tooLong.body)).not.toContain(long);

      const longText = secret('y'.repeat(5001));
      const res = await postTestimony(bisi, circle.id, {
        answered: 'ok',
        text: longText,
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain('yyyy');

      await postTestimony(bisi, circle.id, {
        answered: ' ',
        text: 'ok',
      }).expect(400);
      await postTestimony(bisi, circle.id, {
        answered: 'ok',
        text: 'ok',
        pointId: 'bad id!',
      }).expect(400);
      // 5000 is the longest the app sends.
      await postTestimony(bisi, circle.id, {
        answered: 'a'.repeat(60),
        text: 'b'.repeat(5000),
      }).expect(201);
    });
  });

  describe('prayer requests', () => {
    it('asks for prayer; members read it, the database holds only ciphertext, others are told', async () => {
      const { owner, admin, bisi, tobi, circle } = await familyCircle();
      const text = secret('Pray for my mother’s surgery');
      const res = await postRequest(bisi, circle.id, {
        text: ` ${text} `,
        pointId: 'pt-3',
      });
      expect(res.status).toBe(201);
      const mine = dataOf<CircleRequest>(res);
      expect(mine).toEqual({
        id: expect.any(String) as string,
        memberId: bisi.userId,
        text,
        createdAt: expect.any(String) as string,
        prayedCount: 0,
        pointId: 'pt-3',
      });

      const page = dataOf<CircleRequestPage>(await requests(tobi, circle.id));
      expect(page.items).toEqual([{ ...mine, pointId: undefined }]);
      expect(page.items[0]).not.toHaveProperty('pointId');

      const [raw] = await prisma.$queryRaw<{ textEnc: Buffer }[]>`
        SELECT "textEnc" FROM "CircleRequest" WHERE id = ${mine.id}`;
      expect(Buffer.from(raw.textEnc).toString('latin1')).not.toContain(text);
      expect(Buffer.from(raw.textEnc).toString('latin1')).not.toContain(
        'surgery',
      );

      const told = await prisma.inboxItem.findMany({
        where: {
          href: `/circles/${circle.id}`,
          title: 'Bisi asked for prayer',
        },
      });
      expect(told.map((i) => i.userId).sort()).toEqual(
        [owner, admin, tobi].map((u) => u.userId).sort(),
      );
    });

    it('limits: 200 characters, trimmed, never echoed', async () => {
      const { bisi, circle } = await familyCircle();
      const long = secret('z'.repeat(201));
      const res = await postRequest(bisi, circle.id, { text: long });
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(res.body)).not.toContain('zzzz');
      await postRequest(bisi, circle.id, { text: '   ' }).expect(400);
      await postRequest(bisi, circle.id, { text: 12 }).expect(400);
      await postRequest(bisi, circle.id, { text: 'ok' }, null).expect(400);
      await postRequest(bisi, circle.id, { text: 'a'.repeat(200) }).expect(201);
    });

    it('"I prayed": once a day on the member’s own calendar, and it never ticks Prayer', async () => {
      const { bisi, tobi, circle } = await familyCircle();
      // Tobi lives 25 hours ahead of Bisi's mother: their days never match.
      await prisma.user.update({
        where: { id: tobi.userId },
        data: { timezone: 'Pacific/Kiritimati' },
      });
      const owner = await newUser('Far West', 'Pacific/Pago_Pago');
      await prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: owner.userId,
          role: CircleRole.DOER,
        },
      });
      const r = await ask(bisi, circle.id);

      const first = await pray(tobi, circle.id, r.id);
      expect(first.status).toBe(200);
      const tobiToday = localToday('Pacific/Kiritimati');
      expect(dataOf<CircleRequest>(first)).toMatchObject({
        prayedCount: 1,
        prayedByMe: tobiToday,
      });
      // Again the same day: nothing changes.
      const again = dataOf<CircleRequest>(await pray(tobi, circle.id, r.id));
      expect(again).toMatchObject({ prayedCount: 1, prayedByMe: tobiToday });

      const west = dataOf<CircleRequest>(await pray(owner, circle.id, r.id));
      expect(west).toMatchObject({
        prayedCount: 2,
        prayedByMe: localToday('Pacific/Pago_Pago'),
      });
      expect(localToday('Pacific/Pago_Pago')).not.toBe(tobiToday);

      // Tomorrow (Tobi's yesterday moved back a day): Tobi can pray again.
      await prisma.requestPrayer.updateMany({
        where: { requestId: r.id, userId: tobi.userId },
        data: { localDate: localDateToDb(addDays(tobiToday, -1)) },
      });
      const next = dataOf<CircleRequest>(await pray(tobi, circle.id, r.id));
      expect(next).toMatchObject({ prayedCount: 3, prayedByMe: tobiToday });
      const rows = await prisma.requestPrayer.findMany({
        where: { requestId: r.id, userId: tobi.userId },
        orderBy: { localDate: 'asc' },
      });
      expect(rows.map((row) => localDateFromDb(row.localDate))).toEqual([
        addDays(tobiToday, -1),
        tobiToday,
      ]);

      // Never ticks Prayer.
      expect(
        await prisma.dayTrack.count({
          where: { userId: { in: [tobi.userId, owner.userId, bisi.userId] } },
        }),
      ).toBe(0);
    });

    it('three prayers in 15 minutes: one push to the asker, "Tunde and 2 others"; never for your own', async () => {
      const { owner, admin, bisi, tobi, circle } = await familyCircle();
      const r = await ask(bisi, circle.id);
      await prisma.pushOutbox.deleteMany({ where: { userId: bisi.userId } });
      fake.sent = [];

      await pray(owner, circle.id, r.id).expect(200);
      await pray(admin, circle.id, r.id).expect(200);
      await pray(tobi, circle.id, r.id).expect(200);
      await pray(tobi, circle.id, r.id).expect(200); // same day: no news
      await pray(bisi, circle.id, r.id).expect(200); // her own: nobody told

      const rows = await prisma.pushOutbox.findMany({
        where: { userId: bisi.userId },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: 'PENDING',
        batchKey: `prayed:${r.id}`,
        batchCount: 3,
      });

      // Nothing goes before the window ends.
      await sender.sendDue(new Date());
      const [bisiToken] = await prisma.pushToken.findMany({
        where: { userId: bisi.userId },
      });
      const prayedPushes = () =>
        fake.sent.filter(
          (m) =>
            m.to === bisiToken.token &&
            m.title.includes('prayed for your request'),
        );
      expect(prayedPushes()).toHaveLength(0);
      await sender.sendDue(new Date(Date.now() + 16 * MIN));
      const toBisi = prayedPushes();
      expect(toBisi).toHaveLength(1);
      expect(toBisi[0].title).toBe(
        'Tunde and 2 others prayed for your request',
      );
      expect(toBisi[0].body).toBe(
        `${circle.name} · Your circle is carrying it with you.`,
      );
      const inbox = await prisma.inboxItem.findMany({
        where: { userId: bisi.userId, title: { contains: 'prayed for your' } },
      });
      expect(inbox).toHaveLength(1);
    });

    it('answer: the asker only, once', async () => {
      const { owner, bisi, circle } = await familyCircle();
      const r = await ask(bisi, circle.id);
      const answer = (u: TestUser) =>
        http()
          .post(`${base(circle.id)}/requests/${r.id}/answer`)
          .set(auth(u));

      const denied = await answer(owner);
      expect(denied.status).toBe(403);
      expect(errorOf(denied).code).toBe('REQUEST_AUTHOR_ONLY');

      const done = dataOf<CircleRequest>(await answer(bisi).expect(200));
      expect(done.answeredAt).toEqual(expect.any(String));
      const again = dataOf<CircleRequest>(await answer(bisi).expect(200));
      expect(again.answeredAt).toBe(done.answeredAt);
    });

    it('delete: the asker, the owner or an admin; nobody else', async () => {
      const { owner, admin, bisi, tobi, circle } = await familyCircle();
      const [r1, r2, r3] = [
        await ask(bisi, circle.id),
        await ask(bisi, circle.id),
        await ask(bisi, circle.id),
      ];
      const del = (u: TestUser, id: string) =>
        http()
          .delete(`${base(circle.id)}/requests/${id}`)
          .set(auth(u));
      const denied = await del(tobi, r1.id);
      expect(denied.status).toBe(403);
      expect(errorOf(denied).code).toBe('REMOVE_NOT_ALLOWED');
      await del(bisi, r1.id).expect(204);
      await del(admin, r2.id).expect(204);
      await del(owner, r3.id).expect(204);
      const gone = await del(bisi, r1.id);
      expect(errorOf(gone).code).toBe('REQUEST_NOT_FOUND');
    });
  });

  describe('lists and the circle', () => {
    it('cursor pagination, newest first, on both lists', async () => {
      const { owner, bisi, circle } = await familyCircle();
      const made: string[] = [];
      for (let i = 0; i < 5; i++) made.push((await ask(bisi, circle.id)).id);
      const tMade: string[] = [];
      for (let i = 0; i < 3; i++) {
        tMade.push((await shareTestimony(bisi, circle.id)).id);
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      const sizes: number[] = [];
      do {
        const q: string = `?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
        const page: CircleRequestPage = dataOf<CircleRequestPage>(
          await requests(owner, circle.id, q).expect(200),
        );
        sizes.push(page.items.length);
        seen.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(sizes).toEqual([2, 2, 1]);
      expect(seen).toEqual([...made].reverse());

      const t1 = dataOf<TestimonyPage>(
        await testimonies(owner, circle.id, '?limit=2'),
      );
      const t2 = dataOf<TestimonyPage>(
        await testimonies(owner, circle.id, `?limit=2&cursor=${t1.nextCursor}`),
      );
      expect([...t1.items, ...t2.items].map((t) => t.id)).toEqual(
        [...tMade].reverse(),
      );
      expect(t2.nextCursor).toBeNull();

      await requests(owner, circle.id, '?cursor=nope').expect(400);
      await requests(owner, circle.id, '?limit=0').expect(400);
      await testimonies(owner, circle.id, '?limit=51').expect(400);
    });

    it('GET /circles/:id carries the newest of each, the cursors and the count; the list and the invite look-up never do', async () => {
      const { owner, bisi, circle } = await familyCircle();
      const r = await ask(bisi, circle.id);
      const t = await shareTestimony(bisi, circle.id);
      await amen(owner, circle.id, t.id).expect(200);
      await pray(owner, circle.id, r.id).expect(200);

      const one = dataOf<Circle>(
        await http().get(base(circle.id)).set(auth(owner)).expect(200),
      );
      expect(one.testimonies).toEqual([
        expect.objectContaining({ id: t.id, amens: 1, saidAmen: true }),
      ]);
      expect(one.requests).toEqual([
        expect.objectContaining({
          id: r.id,
          prayedCount: 1,
          prayedByMe: localToday('Africa/Lagos'),
        }),
      ]);
      expect(one).toMatchObject({
        testimonyCount: 1,
        testimoniesNextCursor: null,
        requestsNextCursor: null,
      });

      const list = dataOf<Circle[]>(
        await http().get('/v1/circles').set(auth(owner)).expect(200),
      );
      const inList = list.find((c) => c.id === circle.id)!;
      expect(inList.testimonies).toEqual([]);
      expect(inList.requests).toEqual([]);
      expect(inList).not.toHaveProperty('testimonyCount');
      expect(JSON.stringify(list)).not.toContain(r.text);

      const outsider = await newUser('Visitor');
      const preview = await http()
        .get(`/v1/invites/${one.inviteCode}`)
        .set(auth(outsider))
        .expect(200);
      const shown = JSON.stringify(preview.body);
      expect(shown).not.toContain(r.text);
      expect(shown).not.toContain(t.text);
      expect(dataOf<InvitePreview>(preview)).not.toHaveProperty('testimonies');
    });

    it('non-members get 404 everywhere', async () => {
      const { bisi, outsider, circle } = await familyCircle();
      const r = await ask(bisi, circle.id);
      const t = await shareTestimony(bisi, circle.id);
      const calls = [
        testimonies(outsider, circle.id),
        requests(outsider, circle.id),
        postTestimony(outsider, circle.id, { answered: 'a', text: 'b' }),
        postRequest(outsider, circle.id, { text: 'b' }),
        amen(outsider, circle.id, t.id),
        unAmen(outsider, circle.id, t.id),
        pray(outsider, circle.id, r.id),
        http()
          .post(`${base(circle.id)}/requests/${r.id}/answer`)
          .set(auth(outsider)),
        http()
          .delete(`${base(circle.id)}/requests/${r.id}`)
          .set(auth(outsider)),
        http()
          .delete(`${base(circle.id)}/testimonies/${t.id}`)
          .set(auth(outsider)),
        testimonies(outsider, 'not-a-circle'),
      ];
      for (const res of await Promise.all(calls)) {
        expect(res.status).toBe(404);
        expect(errorOf(res).code).toBe('CIRCLE_NOT_FOUND');
      }
      // A row from another circle is not found in this one.
      const other = await familyCircle();
      const wrong = await amen(other.owner, other.circle.id, t.id);
      expect(errorOf(wrong).code).toBe('TESTIMONY_NOT_FOUND');
      const wrongR = await pray(other.owner, other.circle.id, r.id);
      expect(errorOf(wrongR).code).toBe('REQUEST_NOT_FOUND');
    });

    it('a hidden row is left out of the lists and the circle, and can’t be amened or prayed for', async () => {
      const { owner, bisi, circle } = await familyCircle();
      const r = await ask(bisi, circle.id);
      const keep = await ask(bisi, circle.id);
      const t = await shareTestimony(bisi, circle.id);
      await prisma.circleRequest.update({
        where: { id: r.id },
        data: { hiddenAt: new Date() },
      });
      await prisma.testimony.update({
        where: { id: t.id },
        data: { hiddenAt: new Date() },
      });

      const rs = dataOf<CircleRequestPage>(await requests(owner, circle.id));
      expect(rs.items.map((x) => x.id)).toEqual([keep.id]);
      const ts = dataOf<TestimonyPage>(await testimonies(owner, circle.id));
      expect(ts.items).toEqual([]);
      const one = dataOf<Circle>(
        await http().get(base(circle.id)).set(auth(owner)),
      );
      expect(one.requests.map((x) => x.id)).toEqual([keep.id]);
      expect(one.testimonies).toEqual([]);
      expect(one.testimonyCount).toBe(0);

      expect((await amen(owner, circle.id, t.id)).status).toBe(404);
      expect((await pray(owner, circle.id, r.id)).status).toBe(404);
    });

    it('a row that fails to decrypt is left out and logged by id only', async () => {
      const { owner, bisi, circle } = await familyCircle();
      const good = await ask(bisi, circle.id);
      const bad = await ask(bisi, circle.id);
      const t = await shareTestimony(bisi, circle.id);
      // Flip a byte of the ciphertext (tampered or corrupt).
      const [row] = await prisma.$queryRaw<{ textEnc: Buffer }[]>`
        SELECT "textEnc" FROM "CircleRequest" WHERE id = ${bad.id}`;
      const broken = Buffer.from(row.textEnc);
      broken[broken.length - 1] ^= 0xff;
      await prisma.circleRequest.update({
        where: { id: bad.id },
        data: { textEnc: Uint8Array.from(broken) },
      });
      // A testimony's text moved into the other column doesn't decrypt (contexts differ).
      const [trow] = await prisma.$queryRaw<{ textEnc: Buffer }[]>`
        SELECT "textEnc" FROM "Testimony" WHERE id = ${t.id}`;
      await prisma.testimony.update({
        where: { id: t.id },
        data: { answeredEnc: Uint8Array.from(trow.textEnc) },
      });

      const before = logLines.length;
      const rs = dataOf<CircleRequestPage>(
        await requests(owner, circle.id).expect(200),
      );
      expect(rs.items.map((x) => x.id)).toEqual([good.id]);
      const ts = dataOf<TestimonyPage>(
        await testimonies(owner, circle.id).expect(200),
      );
      expect(ts.items).toEqual([]);
      await http().get(base(circle.id)).set(auth(owner)).expect(200);

      const logged = logLines.slice(before).join('\n');
      expect(logged).toContain(
        `Left circleRequest ${bad.id} out of a list: DecryptionError`,
      );
      expect(logged).toContain(
        `Left testimony ${t.id} out of a list: DecryptionError`,
      );
    });

    it('a member who left: their words stay; a deleted account’s go with it', async () => {
      const { owner, bisi, tobi, circle } = await familyCircle();
      const r = await ask(tobi, circle.id);
      const t = await shareTestimony(tobi, circle.id);
      await amen(bisi, circle.id, t.id).expect(200);
      await pray(bisi, circle.id, r.id).expect(200);
      // Tobi's amen and prayer on someone else's posts.
      const bisis = await shareTestimony(bisi, circle.id);
      const bisiR = await ask(bisi, circle.id);
      await amen(tobi, circle.id, bisis.id).expect(200);
      await pray(tobi, circle.id, bisiR.id).expect(200);

      await http()
        .delete(`${base(circle.id)}/members/me`)
        .set(auth(tobi))
        .expect(204);
      const one = dataOf<Circle>(
        await http().get(base(circle.id)).set(auth(owner)),
      );
      expect(one.members.map((m) => m.id)).not.toContain(tobi.userId);
      expect(one.requests.map((x) => x.memberId)).toContain(tobi.userId);
      expect(one.testimonies.map((x) => x.memberId)).toContain(tobi.userId);
      // Praying for a request of someone who left tells nobody.
      await prisma.pushOutbox.deleteMany({ where: { userId: tobi.userId } });
      await pray(owner, circle.id, r.id).expect(200);
      expect(
        await prisma.pushOutbox.count({ where: { userId: tobi.userId } }),
      ).toBe(0);

      // Delete account: Tobi's testimonies, requests, amens and prayers go; the circle stays.
      await http()
        .delete('/v1/me')
        .set(auth(tobi))
        .send({ password: PASSWORD })
        .expect(200);
      expect(await prisma.testimony.count({ where: { id: t.id } })).toBe(0);
      expect(await prisma.circleRequest.count({ where: { id: r.id } })).toBe(0);
      expect(
        await prisma.testimonyAmen.count({ where: { userId: tobi.userId } }),
      ).toBe(0);
      expect(
        await prisma.requestPrayer.count({ where: { userId: tobi.userId } }),
      ).toBe(0);
      const after = dataOf<Circle>(
        await http().get(base(circle.id)).set(auth(owner)),
      );
      expect(after.testimonies.map((x) => x.id)).toEqual([bisis.id]);
      expect(after.testimonies[0].amens).toBe(0);
      expect(after.requests.map((x) => x.id)).toEqual([bisiR.id]);
      expect(after.requests[0].prayedCount).toBe(0);
    });
  });

  it('no shared text in any log line, inbox item or push', async () => {
    expect(SECRETS.length).toBeGreaterThan(10);
    const logs = logLines.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    const json = (value: unknown) =>
      JSON.stringify(value, (_k, v: unknown) =>
        typeof v === 'bigint' ? v.toString() : v,
      );
    const inbox = json(
      await prisma.inboxItem.findMany({
        where: { user: { email: { endsWith: DOMAIN } } },
      }),
    );
    const outbox = json(
      await prisma.pushOutbox.findMany({
        where: { user: { email: { endsWith: DOMAIN } } },
      }),
    );
    const pushes = JSON.stringify(fake.sent);
    for (const s of SECRETS) {
      const marker = s.slice(-12);
      expect(logs).not.toContain(marker);
      expect(inbox).not.toContain(marker);
      expect(outbox).not.toContain(marker);
      expect(pushes).not.toContain(marker);
    }
  });
});
