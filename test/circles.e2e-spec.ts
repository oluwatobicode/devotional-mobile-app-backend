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
import { addDays, localToday } from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import { CircleBadge, CircleRole } from '../src/generated/prisma/client';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { CIRCLE_RATE_LIMITS } from '../src/modules/circles/circles.controller';
import { MAX_CIRCLES_PER_USER } from '../src/modules/circles/circles.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { Circle, CircleNotify } from '../src/types/circle.types';

/**
 * Block 4.4: circles. Members other than the creator are added straight to
 * the database (joining with a code is tested in circle-members.e2e-spec.ts).
 */

jest.setTimeout(60_000);

const DOMAIN = '@circles-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const CHALLENGES_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/challenges.json'), 'utf8'),
) as unknown;

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
const newKey = () => randomUUID();

type TestUser = { userId: string; access: string; email: string };

describe('Circles (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let counter = 0;
  /** Every response body a circle route sent, checked for emails at the end. */
  const bodies: string[] = [];
  const emails: string[] = [];

  const http = () => request(app.getHttpServer());
  const keep = (res: request.Response) => {
    bodies.push(JSON.stringify(res.body ?? null));
    return res;
  };
  const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.access}` });

  const create = (
    u: TestUser,
    body: unknown,
    key: string | null = newKey(),
  ) => {
    const req = http()
      .post('/v1/circles')
      .set(auth(u))
      .send(body as object);
    if (key) req.set('Idempotency-Key', key);
    return req.then(keep);
  };
  const list = (u: TestUser) =>
    http().get('/v1/circles').set(auth(u)).then(keep);
  const get = (u: TestUser, id: string) =>
    http().get(`/v1/circles/${id}`).set(auth(u)).then(keep);
  const patch = (u: TestUser, id: string, body: unknown) =>
    http()
      .patch(`/v1/circles/${id}`)
      .set(auth(u))
      .send(body as object)
      .then(keep);
  const del = (u: TestUser, id: string) =>
    http().delete(`/v1/circles/${id}`).set(auth(u)).then(keep);
  const setNotify = (u: TestUser, id: string, body: unknown) =>
    http()
      .patch(`/v1/circles/${id}/me/notifications`)
      .set(auth(u))
      .send(body as object)
      .then(keep);

  async function newUser(name = 'Circle Person'): Promise<TestUser> {
    const email = `u-${++counter}-${Date.now()}${DOMAIN}`;
    emails.push(email);
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email,
        name,
        passwordHash: await hashPassword(PASSWORD),
      }),
    });
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { userId: user.id, access: session.accessToken, email };
  }

  /** Puts a user in a circle (what accepting an invite will do in 4.5). */
  const addMember = (
    circleId: string,
    u: TestUser,
    badge: CircleBadge | null = null,
    role: CircleRole = CircleRole.DOER,
  ) =>
    prisma.circleMember.create({
      data: { circleId, userId: u.userId, badge, role },
    });

  const prayer21 = {
    id: 'prayer-21',
    label: '21 Days of Prayer',
    rule: 'Pray 30 min daily',
    minutes: 30,
    startedOn: '2026-12-15',
    totalDays: 21,
  };

  /** A family circle owned by `owner`, with an admin and a plain member. */
  async function familyCircle() {
    const [owner, admin, member, outsider] = await Promise.all([
      newUser('Tobi Owner'),
      newUser('Mummy Admin'),
      newUser('Bisi Member'),
      newUser('Stranger'),
    ]);
    const res = await create(owner, {
      name: 'Adeyemi family',
      type: 'family',
      challenge: prayer21,
    });
    expect(res.status).toBe(201);
    const circle = dataOf<Circle>(res);
    await addMember(circle.id, admin, CircleBadge.ADMIN);
    await addMember(circle.id, member, null, CircleRole.SUPPORTER);
    return { owner, admin, member, outsider, circle };
  }

  const cleanUsers = async () => {
    await prisma.circle.deleteMany({
      where: { members: { some: { user: { email: { endsWith: DOMAIN } } } } },
    });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    await seedChallenges(prisma, CHALLENGES_FILE);
    await cleanUsers();
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  describe('create', () => {
    it('creates a circle in the app’s shape with the caller as owner', async () => {
      const owner = await newUser('Tobi Adeyemi');
      const res = await create(owner, {
        name: '  Adeyemi family ',
        type: 'family',
        challenge: prayer21,
      });
      expect(res.status).toBe(201);
      const circle = dataOf<Circle>(res);
      const today = localToday('Africa/Lagos');
      expect(circle).toEqual({
        id: expect.any(String) as string,
        name: 'Adeyemi family',
        type: 'family',
        inviteCode: expect.stringMatching(
          /^LAMBA-[A-HJKMNP-Z2-9]{4}$/,
        ) as string,
        inviteExpiresOn: addDays(today, 7),
        maxMembers: 12,
        standInGapPerWeek: 1,
        challenge: {
          id: 'prayer-21',
          label: '21 Days of Prayer',
          rule: 'Pray 30 min daily',
          minutes: 30,
          startedOn: today,
          totalDays: 21,
        },
        members: [
          {
            id: owner.userId,
            name: 'Tobi Adeyemi',
            color: 'green',
            role: 'doer',
            badge: 'owner',
            doneToday: false,
            detail: '',
          },
        ],
        testimonies: [],
        requests: [],
        // One circle's response carries the wall's count and cursors (4.8).
        testimonyCount: 0,
        testimoniesNextCursor: null,
        requestsNextCursor: null,
        partner: null,
        notify: { finishes: true, nudges: true, evening: false },
        // 4.7: what the viewer nudged and covered today.
        nudgedToday: [],
        gaps: { coveredToday: [], leftThisWeek: 1 },
      });
      const member = await prisma.circleMember.findFirstOrThrow({
        where: { circleId: circle.id },
      });
      expect(member).toMatchObject({
        userId: owner.userId,
        role: 'DOER',
        badge: 'OWNER',
        notifyEvening: false,
      });
      // Its first invite code, for 7 days (the app goes to the invite screen next).
      const invite = await prisma.circleInvite.findFirstOrThrow({
        where: { circleId: circle.id },
      });
      expect(invite.code).toBe(circle.inviteCode);
      expect(invite.revokedAt).toBeNull();
      expect(
        Math.abs(
          invite.expiresAt.getTime() -
            invite.createdAt.getTime() -
            7 * 24 * 3600_000,
        ),
      ).toBeLessThan(1000);
    });

    it('keeps the minutes a prayer circle picked: 45 comes back as 45, in the rule too', async () => {
      const owner = await newUser();
      const res = await create(owner, {
        name: 'Early risers',
        type: 'group',
        challenge: { ...prayer21, minutes: 45, rule: 'Pray 45 min daily' },
      });
      expect(res.status).toBe(201);
      const circle = dataOf<Circle>(res);
      expect(circle.challenge).toMatchObject({
        id: 'prayer-21',
        minutes: 45,
        rule: 'Pray 45 min daily',
      });
      expect(
        (await prisma.circle.findUniqueOrThrow({ where: { id: circle.id } }))
          .challengeMinutes,
      ).toBe(45);
      expect(
        dataOf<Circle>(await get(owner, circle.id)).challenge,
      ).toMatchObject({ minutes: 45, rule: 'Pray 45 min daily' });

      // Restarting with new minutes (same challenge) keeps the start day.
      const startedOn = circle.challenge!.startedOn;
      const patched = await patch(owner, circle.id, {
        challenge: { ...prayer21, minutes: 60 },
      });
      expect(dataOf<Circle>(patched).challenge).toMatchObject({
        minutes: 60,
        rule: 'Pray 60 min daily',
        startedOn,
      });

      // No minutes sent: the challenge's default.
      const plain = await patch(owner, circle.id, {
        challenge: { id: 'prayer-21' },
      });
      expect(dataOf<Circle>(plain).challenge).toMatchObject({
        minutes: 30,
        rule: 'Pray 30 min daily',
      });

      // A reading challenge has no minutes, whatever is sent; stopping clears them.
      const reading = await patch(owner, circle.id, {
        challenge: { id: 'psalms-7', minutes: 45 },
      });
      expect(dataOf<Circle>(reading).challenge?.minutes).toBeUndefined();
      expect(
        (await prisma.circle.findUniqueOrThrow({ where: { id: circle.id } }))
          .challengeMinutes,
      ).toBeNull();

      // Outside the app's stepper (5–120): 400.
      for (const minutes of [4, 121]) {
        const bad = await patch(owner, circle.id, {
          challenge: { id: 'prayer-21', minutes },
        });
        expect(bad.status).toBe(400);
        expect(errorOf(bad).code).toBe('VALIDATION_FAILED');
      }
    });

    it('is idempotent: the same key twice makes one circle and replays the response', async () => {
      const owner = await newUser();
      const key = newKey();
      const body = { name: 'Cell group', type: 'group', challenge: null };
      const first = await create(owner, body, key);
      const second = await create(owner, body, key);
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(dataOf<Circle>(second)).toEqual(dataOf<Circle>(first));
      expect(
        await prisma.circleMember.count({ where: { userId: owner.userId } }),
      ).toBe(1);

      // A new key is a new circle.
      await create(owner, body, newKey()).then((r) =>
        expect(r.status).toBe(201),
      );
      expect(
        await prisma.circleMember.count({ where: { userId: owner.userId } }),
      ).toBe(2);
    });

    it('needs an Idempotency-Key', async () => {
      const owner = await newUser();
      const res = await create(
        owner,
        { name: 'x', type: 'group', challenge: null },
        null,
      );
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('IDEMPOTENCY_KEY_INVALID');
    });

    it('gives partner circles 2 seats and family / group circles 12', async () => {
      const owner = await newUser();
      const sizes: Record<string, number> = {};
      for (const type of ['partner', 'family', 'group']) {
        const res = await create(owner, {
          name: `${type} circle`,
          type,
          challenge: null,
        });
        expect(res.status).toBe(201);
        sizes[type] = dataOf<Circle>(res).maxMembers;
      }
      expect(sizes).toEqual({ partner: 2, family: 12, group: 12 });

      const partner = dataOf<Circle[]>(await list(owner)).find(
        (c) => c.type === 'partner',
      );
      expect(partner?.partner).toEqual({
        partnerId: '',
        streak: 0,
        focus: '',
        todayTracks: [],
      });
    });

    it('refuses an unknown challenge (400 UNKNOWN_CHALLENGE) and creates nothing', async () => {
      const owner = await newUser();
      const res = await create(owner, {
        name: 'x',
        type: 'group',
        challenge: { ...prayer21, id: 'no-such-challenge' },
      });
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('UNKNOWN_CHALLENGE');
      expect(
        await prisma.circleMember.count({ where: { userId: owner.userId } }),
      ).toBe(0);
    });

    it('refuses a bad body (400 VALIDATION_FAILED)', async () => {
      const owner = await newUser();
      for (const body of [
        { name: '', type: 'family', challenge: null },
        { name: 'x', type: 'church', challenge: null },
        { name: 'x'.repeat(41), type: 'family', challenge: null },
      ]) {
        const res = await create(owner, body);
        expect(res.status).toBe(400);
        expect(errorOf(res).code).toBe('VALIDATION_FAILED');
      }
    });

    it(`caps one person at ${MAX_CIRCLES_PER_USER} circles (409 CIRCLE_LIMIT_REACHED)`, async () => {
      const owner = await newUser();
      for (let i = 0; i < MAX_CIRCLES_PER_USER - 1; i++) {
        await prisma.circle.create({
          data: {
            name: `seeded ${i}`,
            type: 'GROUP',
            maxMembers: 12,
            members: { create: { userId: owner.userId, role: 'DOER' } },
          },
        });
      }
      const body = { name: 'last one', type: 'group', challenge: null };
      expect((await create(owner, body)).status).toBe(201);
      const over = await create(owner, body);
      expect(over.status).toBe(409);
      expect(errorOf(over).code).toBe('CIRCLE_LIMIT_REACHED');

      // Circles left or deleted don't count.
      const [left, gone] = await prisma.circleMember.findMany({
        where: { userId: owner.userId },
        take: 2,
      });
      await prisma.circleMember.update({
        where: { id: left.id },
        data: { leftAt: new Date() },
      });
      await prisma.circle.update({
        where: { id: gone.circleId },
        data: { deletedAt: new Date() },
      });
      expect((await create(owner, body)).status).toBe(201);
    });

    it('two creates at once can’t both take the last place', async () => {
      const owner = await newUser();
      for (let i = 0; i < MAX_CIRCLES_PER_USER - 1; i++) {
        await prisma.circle.create({
          data: {
            name: `seeded ${i}`,
            type: 'GROUP',
            maxMembers: 12,
            members: { create: { userId: owner.userId, role: 'DOER' } },
          },
        });
      }
      const body = { name: 'race', type: 'group', challenge: null };
      const results = await Promise.all([
        create(owner, body),
        create(owner, body),
        create(owner, body),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      expect(
        await prisma.circleMember.count({ where: { userId: owner.userId } }),
      ).toBe(MAX_CIRCLES_PER_USER);
    });

    it(`limits creates to ${CIRCLE_RATE_LIMITS.create.default.limit} an hour per user`, async () => {
      const owner = await newUser();
      const { limit } = CIRCLE_RATE_LIMITS.create.default;
      const body = { name: 'many', type: 'group', challenge: null };
      for (let i = 0; i < limit; i++) {
        expect((await create(owner, body)).status).toBe(201);
      }
      const res = await create(owner, body);
      expect(res.status).toBe(429);
      expect(errorOf(res).code).toBe('RATE_LIMITED');
    });
  });

  describe('list and get', () => {
    it('lists only my circles, oldest first, and gets one I’m in', async () => {
      const { owner, member, outsider, circle } = await familyCircle();
      const other = await create(owner, {
        name: 'Second',
        type: 'partner',
        challenge: null,
      });

      const mine = dataOf<Circle[]>(await list(owner));
      expect(mine.map((c) => c.id)).toEqual([
        circle.id,
        dataOf<Circle>(other).id,
      ]);
      expect(dataOf<Circle[]>(await list(member)).map((c) => c.id)).toEqual([
        circle.id,
      ]);
      expect(dataOf<Circle[]>(await list(outsider))).toEqual([]);

      const res = await get(member, circle.id);
      expect(res.status).toBe(200);
      const seen = dataOf<Circle>(res);
      expect(
        seen.members.map((m) => [m.name, m.color, m.role, m.badge]),
      ).toEqual([
        ['Tobi Owner', 'green', 'doer', 'owner'],
        ['Mummy Admin', 'coral', 'doer', 'admin'],
        ['Bisi Member', 'teal', 'supporter', undefined],
      ]);
      expect(Object.keys(seen.members[0]).sort()).toEqual(
        ['badge', 'color', 'detail', 'doneToday', 'id', 'name', 'role'].sort(),
      );
    });

    it('a non-member, a malformed id and a missing circle all get the same 404', async () => {
      const { outsider, member, circle } = await familyCircle();
      const responses = [
        await get(outsider, circle.id),
        await get(outsider, randomUUID()),
        await get(outsider, 'not-a-uuid'),
        await patch(outsider, circle.id, { name: 'Mine now' }),
        await del(outsider, circle.id),
        await setNotify(outsider, circle.id, { evening: true }),
      ];
      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(responses[0].body);
      }
      expect(errorOf(responses[0]).code).toBe('CIRCLE_NOT_FOUND');

      // Someone who left is outside too.
      await prisma.circleMember.updateMany({
        where: { circleId: circle.id, userId: member.userId },
        data: { leftAt: new Date() },
      });
      expect((await get(member, circle.id)).status).toBe(404);
      expect(dataOf<Circle[]>(await list(member))).toEqual([]);
    });

    it('a circle closed by staff (deletedAt) is gone for its members', async () => {
      const { owner, circle } = await familyCircle();
      await prisma.circle.update({
        where: { id: circle.id },
        data: { deletedAt: new Date() },
      });
      expect((await get(owner, circle.id)).status).toBe(404);
      expect(dataOf<Circle[]>(await list(owner))).toEqual([]);
    });
  });

  describe('update', () => {
    it('the owner and an admin can rename; a member gets 403 CIRCLE_ADMIN_ONLY', async () => {
      const { owner, admin, member, circle } = await familyCircle();

      const byOwner = await patch(owner, circle.id, { name: 'Adeyemi home' });
      expect(byOwner.status).toBe(200);
      expect(dataOf<Circle>(byOwner).name).toBe('Adeyemi home');

      const byAdmin = await patch(admin, circle.id, { name: ' Family altar ' });
      expect(byAdmin.status).toBe(200);
      expect(dataOf<Circle>(byAdmin).name).toBe('Family altar');
      expect(dataOf<Circle>(byAdmin).notify).toEqual({
        finishes: true,
        nudges: true,
        evening: false,
      });

      const byMember = await patch(member, circle.id, { name: 'Nope' });
      expect(byMember.status).toBe(403);
      expect(errorOf(byMember).code).toBe('CIRCLE_ADMIN_ONLY');
      expect(dataOf<Circle>(await get(member, circle.id)).name).toBe(
        'Family altar',
      );
    });

    it('changes the challenge: same one keeps its start day, another starts today, null stops it', async () => {
      const { owner, admin, circle } = await familyCircle();
      await prisma.circle.update({
        where: { id: circle.id },
        data: { challengeStartOn: new Date('2026-12-01T00:00:00.000Z') },
      });

      const same = await patch(owner, circle.id, {
        challenge: { ...prayer21, minutes: 45 },
      });
      expect(same.status).toBe(200);
      expect(dataOf<Circle>(same).challenge?.startedOn).toBe('2026-12-01');

      const other = await patch(admin, circle.id, {
        challenge: { id: 'psalms-7' },
      });
      expect(dataOf<Circle>(other).challenge).toEqual({
        id: 'psalms-7',
        label: '7 days of Psalms',
        rule: 'Read 1 psalm daily',
        startedOn: localToday('Africa/Lagos'),
        totalDays: 7,
      });

      const unknown = await patch(owner, circle.id, {
        challenge: { id: 'nope' },
      });
      expect(unknown.status).toBe(400);
      expect(errorOf(unknown).code).toBe('UNKNOWN_CHALLENGE');

      const stopped = await patch(owner, circle.id, { challenge: null });
      expect(dataOf<Circle>(stopped).challenge).toBeNull();
      const row = await prisma.circle.findUniqueOrThrow({
        where: { id: circle.id },
      });
      expect(row.challengeId).toBeNull();
      expect(row.challengeStartOn).toBeNull();
    });

    it('an empty PATCH is 400', async () => {
      const { owner, circle } = await familyCircle();
      const res = await patch(owner, circle.id, {});
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    });
  });

  describe('delete', () => {
    it('only the owner can delete; admins and members get 403 CIRCLE_OWNER_ONLY', async () => {
      const { owner, admin, member, circle } = await familyCircle();
      for (const u of [admin, member]) {
        const res = await del(u, circle.id);
        expect(res.status).toBe(403);
        expect(errorOf(res).code).toBe('CIRCLE_OWNER_ONLY');
      }

      const res = await del(owner, circle.id);
      expect(res.status).toBe(204);
      expect(
        await prisma.circle.findUnique({ where: { id: circle.id } }),
      ).toBeNull();
      expect(
        await prisma.circleMember.count({ where: { circleId: circle.id } }),
      ).toBe(0);
      for (const u of [owner, admin, member]) {
        expect((await get(u, circle.id)).status).toBe(404);
        expect(dataOf<Circle[]>(await list(u))).toEqual([]);
      }
      expect((await del(owner, circle.id)).status).toBe(404);
    });
  });

  describe('per-circle switches', () => {
    it('round-trip: PATCH changes only what is sent, and only for the caller', async () => {
      const { owner, member, circle } = await familyCircle();

      const res = await setNotify(member, circle.id, {
        evening: true,
        nudges: false,
      });
      expect(res.status).toBe(200);
      expect(dataOf<CircleNotify>(res)).toEqual({
        finishes: true,
        nudges: false,
        evening: true,
      });

      const again = await setNotify(member, circle.id, { finishes: false });
      expect(dataOf<CircleNotify>(again)).toEqual({
        finishes: false,
        nudges: false,
        evening: true,
      });
      expect(dataOf<Circle>(await get(member, circle.id)).notify).toEqual({
        finishes: false,
        nudges: false,
        evening: true,
      });
      expect(
        dataOf<Circle[]>(await list(member)).find((c) => c.id === circle.id)
          ?.notify,
      ).toEqual({ finishes: false, nudges: false, evening: true });

      // The owner's switches are untouched.
      expect(dataOf<Circle>(await get(owner, circle.id)).notify).toEqual({
        finishes: true,
        nudges: true,
        evening: false,
      });

      for (const body of [{}, { evening: 'on' }]) {
        const bad = await setNotify(member, circle.id, body);
        expect(bad.status).toBe(400);
        expect(errorOf(bad).code).toBe('VALIDATION_FAILED');
      }
    });
  });

  describe('delete account', () => {
    it('a member who deletes their account leaves the circle; an owner’s circle passes to the admin', async () => {
      const { owner, member, admin, circle } = await familyCircle();

      await http()
        .delete('/v1/me')
        .set(auth(member))
        .send({ password: PASSWORD })
        .expect(200);
      const afterMember = dataOf<Circle>(await get(owner, circle.id));
      expect(afterMember.members.map((m) => m.id)).toEqual([
        owner.userId,
        admin.userId,
      ]);

      await http()
        .delete('/v1/me')
        .set(auth(owner))
        .send({ password: PASSWORD })
        .expect(200);
      // backend.md §16 step 2: the oldest admin takes over.
      const afterOwner = dataOf<Circle>(await get(admin, circle.id));
      expect(afterOwner.members).toEqual([
        expect.objectContaining({ id: admin.userId, badge: 'owner' }),
      ]);
    });
  });

  it('never sends an email address in any circle response', () => {
    expect(bodies.length).toBeGreaterThan(30);
    const all = bodies.join('\n');
    expect(all).not.toContain(DOMAIN);
    for (const email of emails) expect(all).not.toContain(email);
    expect(all).not.toMatch(/"email"/);
  });
});
