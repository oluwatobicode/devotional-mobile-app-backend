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
import { handOverCirclesOf } from '../src/modules/circles/circle-membership';
import {
  CirclesService,
  MAX_CIRCLES_PER_USER,
} from '../src/modules/circles/circles.service';
import { INVITE_IP_LIMIT } from '../src/modules/circles/guards/invite-ip-throttle.guard';
import { INVITE_RATE_LIMITS } from '../src/modules/circles/invites.controller';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import { PushSenderService } from '../src/modules/notifications/push-sender.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { userSyncLockKey } from '../src/prisma/user-sync-lock';
import { RedisService } from '../src/redis/redis.service';
import type { Circle, InvitePreview } from '../src/types/circle.types';

/**
 * Block 4.5: invite codes, joining, members (role, badge, remove, leave, handover), and the
 * Wave 2 wiring: deleting a circle notifies the other members.
 */

jest.setTimeout(90_000);

const DOMAIN = '@circle-members-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const CHALLENGES_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/challenges.json'), 'utf8'),
) as unknown;
const CODE_PATTERN = /^LAMBA-[A-HJKMNP-Z2-9]{4}$/;

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;
const newKey = () => randomUUID();

let ipCounter = 0;
/** A fresh client IP (trust proxy 1: X-Forwarded-For is req.ip), so tests don't share the per-IP count. */
const nextIp = () =>
  `10.${(++ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;

/** Stands in for Expo: records what would be sent. */
class FakePushProvider extends PushProvider {
  sent: PushMessage[] = [];
  send(messages: PushMessage[]): Promise<PushTicket[]> {
    this.sent.push(...messages);
    return Promise.resolve(
      messages.map((_, i) => ({ status: 'ok' as const, id: `t-${i}` })),
    );
  }
  getReceipts(): Promise<Map<string, PushReceipt>> {
    return Promise.resolve(new Map<string, PushReceipt>());
  }
}

type TestUser = { userId: string; access: string; name: string };

describe('Circle invites and members (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sender: PushSenderService;
  const fake = new FakePushProvider();
  let counter = 0;
  const bodies: string[] = [];

  const http = () => request(app.getHttpServer());
  const keep = (res: request.Response) => {
    bodies.push(JSON.stringify(res.body ?? null));
    return res;
  };
  const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.access}` });

  async function newUser(name = 'Circle Person'): Promise<TestUser> {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${Date.now()}${DOMAIN}`,
        name,
        passwordHash: await hashPassword(PASSWORD),
      }),
    });
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { userId: user.id, access: session.accessToken, name };
  }

  const createCircle = (u: TestUser, body: object) =>
    http()
      .post('/v1/circles')
      .set(auth(u))
      .set('Idempotency-Key', newKey())
      .send(body)
      .then(keep);
  const getCircle = (u: TestUser, id: string) =>
    http().get(`/v1/circles/${id}`).set(auth(u)).then(keep);
  const renew = (u: TestUser, id: string) =>
    http().post(`/v1/circles/${id}/invite`).set(auth(u)).then(keep);
  const lookup = (u: TestUser, code: string, ip = nextIp()) =>
    http()
      .get(`/v1/invites/${encodeURIComponent(code)}`)
      .set(auth(u))
      .set('X-Forwarded-For', ip)
      .then(keep);
  const accept = (
    u: TestUser,
    code: string,
    role: string = 'doer',
    opts: { key?: string | null; ip?: string } = {},
  ) => {
    const req = http()
      .post(`/v1/invites/${encodeURIComponent(code)}/accept`)
      .set(auth(u))
      .set('X-Forwarded-For', opts.ip ?? nextIp());
    const key = opts.key === undefined ? newKey() : opts.key;
    if (key) req.set('Idempotency-Key', key);
    return req.send({ role }).then(keep);
  };
  const patchMember = (
    u: TestUser,
    circleId: string,
    memberId: string,
    body: object,
  ) =>
    http()
      .patch(`/v1/circles/${circleId}/members/${memberId}`)
      .set(auth(u))
      .send(body)
      .then(keep);
  const removeMember = (u: TestUser, circleId: string, memberId: string) =>
    http()
      .delete(`/v1/circles/${circleId}/members/${memberId}`)
      .set(auth(u))
      .then(keep);

  const prayer21 = { id: 'prayer-21', minutes: 45 };

  /** A family circle made through the API (so it has a code), with the owner only. */
  async function circleOf(owner: TestUser, type = 'family') {
    const res = await createCircle(owner, {
      name: `${owner.name}'s circle`,
      type,
      challenge: prayer21,
    });
    expect(res.status).toBe(201);
    return dataOf<Circle>(res);
  }

  /** Puts people in a circle straight in the database (seat filling). */
  const addMembers = async (
    circleId: string,
    users: TestUser[],
    badge: CircleBadge | null = null,
  ) => {
    for (const u of users) {
      await prisma.circleMember.create({
        data: {
          circleId,
          userId: u.userId,
          role: CircleRole.DOER,
          badge,
          joinedAt: nextJoinedAt(),
        },
      });
    }
  };

  /**
   * Strictly increasing join times. Two rows made in the same millisecond tie on
   * `joinedAt` (3-digit precision) and are then ordered by their random ids, so tests that
   * expect "oldest first" set the time explicitly.
   */
  let lastJoinedAt = 0;
  const nextJoinedAt = () => {
    lastJoinedAt = Math.max(Date.now() + 1, lastJoinedAt + 1);
    return new Date(lastJoinedAt);
  };

  const activeIds = async (circleId: string) =>
    (
      await prisma.circleMember.findMany({
        where: { circleId, leftAt: null },
        orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
        select: { userId: true },
      })
    ).map((m) => m.userId);

  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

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
    await seedChallenges(prisma, CHALLENGES_FILE);
    await cleanUsers();
  });

  afterAll(async () => {
    if (prisma) await cleanUsers();
    await redis?.client.flushdb();
    await app?.close();
  });

  describe('invite codes', () => {
    it('every member sees the live code; owner and admins renew it, and the old one stops working', async () => {
      const [owner, admin, member] = await Promise.all([
        newUser('Tobi'),
        newUser('Mummy'),
        newUser('Bisi'),
      ]);
      const circle = await circleOf(owner);
      await addMembers(circle.id, [admin], CircleBadge.ADMIN);
      await addMembers(circle.id, [member]);
      const first = circle.inviteCode!;
      expect(first).toMatch(CODE_PATTERN);
      expect(dataOf<Circle>(await getCircle(member, circle.id))).toMatchObject({
        inviteCode: first,
        inviteExpiresOn: addDays(localToday('Africa/Lagos'), 7),
      });

      expectError(await renew(member, circle.id), 403, 'CIRCLE_ADMIN_ONLY');

      const byAdmin = await renew(admin, circle.id);
      expect(byAdmin.status).toBe(201);
      const second = dataOf<Circle>(byAdmin).inviteCode!;
      expect(second).toMatch(CODE_PATTERN);
      expect(second).not.toBe(first);
      const byOwner = dataOf<Circle>(await renew(owner, circle.id)).inviteCode!;
      expect(byOwner).not.toBe(second);

      const stranger = await newUser();
      for (const old of [first, second]) {
        expectError(await lookup(stranger, old), 404, 'INVITE_INVALID');
        expectError(await accept(stranger, old), 404, 'INVITE_INVALID');
      }
      expect((await lookup(stranger, byOwner)).status).toBe(200);
      // One live code per circle.
      expect(
        await prisma.circleInvite.count({
          where: { circleId: circle.id, revokedAt: null },
        }),
      ).toBe(1);
    });

    it('an expired code is hidden from the circle and refused, until someone renews it', async () => {
      const owner = await newUser('Tobi');
      const circle = await circleOf(owner);
      await prisma.circleInvite.updateMany({
        where: { circleId: circle.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      expect(dataOf<Circle>(await getCircle(owner, circle.id))).toMatchObject({
        inviteCode: null,
        inviteExpiresOn: null,
      });
      const stranger = await newUser();
      expectError(
        await lookup(stranger, circle.inviteCode!),
        404,
        'INVITE_INVALID',
      );
      expectError(
        await accept(stranger, circle.inviteCode!),
        404,
        'INVITE_INVALID',
      );
      const renewed = dataOf<Circle>(await renew(owner, circle.id));
      expect(renewed.inviteCode).toMatch(CODE_PATTERN);
      expect((await accept(stranger, renewed.inviteCode!)).status).toBe(201);
    });
  });

  describe('look-up', () => {
    it('shows the join screen’s details, nothing private; any case works', async () => {
      const owner = await newUser('Tobi Adeyemi');
      const circle = await circleOf(owner);
      const other = await newUser('Bisi');
      await addMembers(circle.id, [other]);
      const visitor = await newUser('Visitor');
      const code = circle.inviteCode!;

      const res = await lookup(visitor, code);
      expect(res.status).toBe(200);
      expect(dataOf<InvitePreview>(res)).toEqual({
        id: circle.id,
        code,
        name: "Tobi Adeyemi's circle",
        type: 'family',
        memberCount: 2,
        maxMembers: 12,
        full: false,
        isMember: false,
        challenge: {
          id: 'prayer-21',
          label: '21 Days of Prayer',
          rule: 'Pray 45 min daily',
          minutes: 45,
          startedOn: localToday('Africa/Lagos'),
          totalDays: 21,
        },
        owner: { name: 'Tobi Adeyemi', color: 'green' },
        expiresOn: addDays(localToday('Africa/Lagos'), 7),
      });

      for (const variant of [
        code.toLowerCase(),
        code.slice(6),
        code.slice(6).toLowerCase(),
        code.replace('-', ''),
      ]) {
        const again = await lookup(visitor, variant);
        expect(again.status).toBe(200);
        expect(dataOf<InvitePreview>(again).code).toBe(code);
      }
      expect(dataOf<InvitePreview>(await lookup(owner, code)).isMember).toBe(
        true,
      );
    });

    it('unknown, malformed and revoked codes all get the same 404 INVITE_INVALID', async () => {
      const owner = await newUser();
      const circle = await circleOf(owner);
      await renew(owner, circle.id); // revokes circle.inviteCode
      const visitor = await newUser();
      const responses = [
        await lookup(visitor, circle.inviteCode!),
        await lookup(visitor, 'LAMBA-0000'),
        await lookup(visitor, 'nonsense'),
        await lookup(visitor, 'LAMBA-ZZZZZ'),
      ];
      // An unused code from the alphabet: try a few until one is free.
      for (const body of ['AAAA', 'BBBB', 'CCCC']) {
        const code = `LAMBA-${body}`;
        if (!(await prisma.circleInvite.findUnique({ where: { code } }))) {
          responses.push(await lookup(visitor, code));
          break;
        }
      }
      for (const res of responses) {
        expectError(res, 404, 'INVITE_INVALID');
        expect(res.body).toEqual(responses[0].body);
      }
    });

    it('a full circle still answers, with full: true (the app shows its "circle is full" screen)', async () => {
      const owner = await newUser();
      const circle = await circleOf(owner, 'partner');
      const partner = await newUser('Partner');
      await addMembers(circle.id, [partner]);
      const res = await lookup(await newUser(), circle.inviteCode!);
      expect(res.status).toBe(200);
      expect(dataOf<InvitePreview>(res)).toMatchObject({
        type: 'partner',
        memberCount: 2,
        maxMembers: 2,
        full: true,
      });
    });
  });

  describe('accept', () => {
    it('joins as a supporter, tells the owner, and a second accept changes nothing (200)', async () => {
      const owner = await newUser('Tobi');
      const circle = await circleOf(owner);
      const joiner = await newUser('Bisi');

      const res = await accept(
        joiner,
        circle.inviteCode!.toLowerCase(),
        'supporter',
      );
      expect(res.status).toBe(201);
      const joined = dataOf<Circle>(res);
      expect(joined.id).toBe(circle.id);
      expect(joined.members).toEqual([
        expect.objectContaining({
          id: owner.userId,
          badge: 'owner',
          color: 'green',
        }),
        {
          id: joiner.userId,
          name: 'Bisi',
          color: 'coral',
          role: 'supporter',
          doneToday: false,
          detail: 'Cheering', // supporters aren't counted on the board (4.6)
        },
      ]);
      expect(joined.notify).toEqual({
        finishes: true,
        nudges: true,
        evening: false,
      });

      const note = await prisma.inboxItem.findFirstOrThrow({
        where: { userId: owner.userId, title: { contains: 'joined' } },
      });
      expect(note).toMatchObject({
        title: `Bisi joined Tobi's circle`,
        href: `/circles/${circle.id}`,
      });

      // Already in: 200, same circle, role unchanged, no new notification.
      const again = await accept(joiner, circle.inviteCode!, 'doer');
      expect(again.status).toBe(200);
      expect(
        dataOf<Circle>(again).members.find((m) => m.id === joiner.userId)?.role,
      ).toBe('supporter');
      expect(
        await prisma.inboxItem.count({
          where: { userId: owner.userId, title: { contains: 'joined' } },
        }),
      ).toBe(1);
    });

    it('the same Idempotency-Key twice makes one membership and replays the answer', async () => {
      const owner = await newUser();
      const circle = await circleOf(owner);
      const joiner = await newUser();
      const key = newKey();
      const first = await accept(joiner, circle.inviteCode!, 'doer', { key });
      const second = await accept(joiner, circle.inviteCode!, 'doer', { key });
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(dataOf<Circle>(second)).toEqual(dataOf<Circle>(first));
      expect(
        await prisma.circleMember.count({
          where: { circleId: circle.id, userId: joiner.userId },
        }),
      ).toBe(1);

      expectError(
        await accept(joiner, circle.inviteCode!, 'doer', { key: null }),
        400,
        'IDEMPOTENCY_KEY_INVALID',
      );
      expectError(
        await accept(joiner, circle.inviteCode!, 'leader'),
        400,
        'VALIDATION_FAILED',
      );
    });

    it('a full circle is 409 CIRCLE_FULL', async () => {
      const owner = await newUser();
      const circle = await circleOf(owner);
      const others = await Promise.all(
        Array.from({ length: 11 }, () => newUser()),
      );
      await addMembers(circle.id, others);
      const late = await newUser();
      expectError(await accept(late, circle.inviteCode!), 409, 'CIRCLE_FULL');
      expect(await activeIds(circle.id)).toHaveLength(12);
    });

    it('people racing for the last seat: exactly one gets in', async () => {
      const owner = await newUser();
      const circle = await circleOf(owner);
      await addMembers(
        circle.id,
        await Promise.all(Array.from({ length: 10 }, () => newUser())),
      );
      const racers = await Promise.all(
        Array.from({ length: 6 }, () => newUser()),
      );
      const results = await Promise.all(
        racers.map((u) => accept(u, circle.inviteCode!)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([
        201, 409, 409, 409, 409, 409,
      ]);
      for (const r of results.filter((x) => x.status === 409)) {
        expect(errorOf(r).code).toBe('CIRCLE_FULL');
      }
      expect(await activeIds(circle.id)).toHaveLength(12);
    });

    it('a partner circle takes two; each sees the other as partner', async () => {
      const owner = await newUser('Tobi');
      const circle = await circleOf(owner, 'partner');
      expect(circle.partner?.partnerId).toBe('');
      const partner = await newUser('Ada');
      const joined = dataOf<Circle>(await accept(partner, circle.inviteCode!));
      expect(joined.partner?.partnerId).toBe(owner.userId);
      expect(
        dataOf<Circle>(await getCircle(owner, circle.id)).partner?.partnerId,
      ).toBe(partner.userId);
      expectError(
        await accept(await newUser(), circle.inviteCode!),
        409,
        'CIRCLE_FULL',
      );
    });

    it(`joining counts toward the ${MAX_CIRCLES_PER_USER}-circle cap (409 CIRCLE_LIMIT_REACHED), under the same lock as creating`, async () => {
      const owner = await newUser();
      const circle = await circleOf(owner);
      const busy = await newUser();
      for (let i = 0; i < MAX_CIRCLES_PER_USER; i++) {
        await prisma.circle.create({
          data: {
            name: `seeded ${i}`,
            type: 'GROUP',
            maxMembers: 12,
            members: { create: { userId: busy.userId, role: 'DOER' } },
          },
        });
      }
      expectError(
        await accept(busy, circle.inviteCode!),
        409,
        'CIRCLE_LIMIT_REACHED',
      );

      // One place left: a join and a create at once can't both take it.
      const one = await prisma.circleMember.findFirstOrThrow({
        where: { userId: busy.userId },
      });
      await prisma.circleMember.update({
        where: { id: one.id },
        data: { leftAt: new Date() },
      });
      const [joined, created] = await Promise.all([
        accept(busy, circle.inviteCode!),
        createCircle(busy, { name: 'race', type: 'group', challenge: null }),
      ]);
      expect([joined.status, created.status].sort()).toEqual([201, 409]);
      expect(
        await prisma.circleMember.count({
          where: { userId: busy.userId, leftAt: null },
        }),
      ).toBe(MAX_CIRCLES_PER_USER);
    });
  });

  describe('roles and badges', () => {
    async function circleWithAll() {
      const [owner, admin, member, other] = await Promise.all([
        newUser('Owner'),
        newUser('Admin'),
        newUser('Member'),
        newUser('Other'),
      ]);
      const circle = await circleOf(owner);
      await addMembers(circle.id, [admin], CircleBadge.ADMIN);
      await addMembers(circle.id, [member, other]);
      return { owner, admin, member, other, circle };
    }
    const roleOf = (c: Circle, u: TestUser) =>
      c.members.find((m) => m.id === u.userId);

    it('anyone changes their own role; owner and admins change anyone’s', async () => {
      const { owner, admin, member, other, circle } = await circleWithAll();

      const mine = await patchMember(member, circle.id, 'me', {
        role: 'supporter',
      });
      expect(mine.status).toBe(200);
      expect(roleOf(dataOf<Circle>(mine), member)?.role).toBe('supporter');

      expectError(
        await patchMember(member, circle.id, other.userId, {
          role: 'supporter',
        }),
        403,
        'CIRCLE_ADMIN_ONLY',
      );

      const byAdmin = await patchMember(admin, circle.id, other.userId, {
        role: 'supporter',
      });
      expect(roleOf(dataOf<Circle>(byAdmin), other)?.role).toBe('supporter');
      const onOwner = await patchMember(admin, circle.id, owner.userId, {
        role: 'supporter',
      });
      expect(roleOf(dataOf<Circle>(onOwner), owner)).toMatchObject({
        role: 'supporter',
        badge: 'owner',
      });
    });

    it('only the owner makes or unmakes admins, and the owner’s badge can’t change', async () => {
      const { owner, admin, member, other, circle } = await circleWithAll();

      expectError(
        await patchMember(admin, circle.id, member.userId, { badge: 'admin' }),
        403,
        'CIRCLE_OWNER_ONLY',
      );
      expectError(
        await patchMember(member, circle.id, 'me', { badge: 'admin' }),
        403,
        'CIRCLE_OWNER_ONLY',
      );

      const made = await patchMember(owner, circle.id, member.userId, {
        badge: 'admin',
      });
      expect(roleOf(dataOf<Circle>(made), member)?.badge).toBe('admin');
      const unmade = await patchMember(owner, circle.id, admin.userId, {
        badge: null,
      });
      expect(roleOf(dataOf<Circle>(unmade), admin)?.badge).toBeUndefined();

      expectError(
        await patchMember(owner, circle.id, 'me', { badge: 'admin' }),
        403,
        'CIRCLE_OWNER_PROTECTED',
      );
      expectError(
        await patchMember(owner, circle.id, owner.userId, { badge: null }),
        403,
        'CIRCLE_OWNER_PROTECTED',
      );
      expectError(
        await patchMember(owner, circle.id, other.userId, { badge: 'owner' }),
        400,
        'VALIDATION_FAILED',
      );
      expectError(
        await patchMember(owner, circle.id, randomUUID(), { role: 'doer' }),
        404,
        'MEMBER_NOT_FOUND',
      );
      expectError(
        await patchMember(owner, circle.id, 'not-an-id', { role: 'doer' }),
        404,
        'MEMBER_NOT_FOUND',
      );
      const outsider = await newUser();
      expectError(
        await patchMember(outsider, circle.id, 'me', { role: 'doer' }),
        404,
        'CIRCLE_NOT_FOUND',
      );
    });
  });

  describe('remove and leave', () => {
    it('owner and admins remove members; only the owner removes an admin; nobody removes the owner', async () => {
      const [owner, admin, admin2, member, other] = await Promise.all([
        newUser('Owner'),
        newUser('Admin'),
        newUser('Admin Two'),
        newUser('Member'),
        newUser('Other'),
      ]);
      const circle = await circleOf(owner);
      await addMembers(circle.id, [admin, admin2], CircleBadge.ADMIN);
      await addMembers(circle.id, [member, other]);

      expectError(
        await removeMember(member, circle.id, other.userId),
        403,
        'CIRCLE_ADMIN_ONLY',
      );
      expectError(
        await removeMember(admin, circle.id, admin2.userId),
        403,
        'CIRCLE_OWNER_ONLY',
      );
      expectError(
        await removeMember(admin, circle.id, owner.userId),
        403,
        'CIRCLE_OWNER_PROTECTED',
      );

      expect((await removeMember(admin, circle.id, member.userId)).status).toBe(
        204,
      );
      expect((await removeMember(owner, circle.id, admin2.userId)).status).toBe(
        204,
      );
      expect(await activeIds(circle.id)).toEqual([
        owner.userId,
        admin.userId,
        other.userId,
      ]);
      expectError(await getCircle(member, circle.id), 404, 'CIRCLE_NOT_FOUND');
      expectError(
        await removeMember(owner, circle.id, member.userId),
        404,
        'MEMBER_NOT_FOUND',
      );

      // The removed person is told in the inbox, without a push.
      const item = await prisma.inboxItem.findFirstOrThrow({
        where: { userId: member.userId },
      });
      expect(item.title).toBe(`You’re no longer in Owner's circle`);
      expect(
        await prisma.pushOutbox.count({ where: { userId: member.userId } }),
      ).toBe(0);

      // Each removal renewed the code (Phase 4 fix C): the one they knew is dead.
      expectError(
        await accept(member, circle.inviteCode!, 'doer'),
        404,
        'INVITE_INVALID',
      );
      // With a code someone sends them now, they come back as a fresh member.
      await prisma.circleMember.updateMany({
        where: { circleId: circle.id, userId: member.userId },
        data: { notifyEvening: true },
      });
      const fresh = dataOf<Circle>(await getCircle(owner, circle.id));
      expect(fresh.inviteCode).not.toBe(circle.inviteCode);
      const back = await accept(member, fresh.inviteCode!, 'supporter');
      expect(back.status).toBe(201);
      expect(dataOf<Circle>(back).notify.evening).toBe(false);
      const row = await prisma.circleMember.findUniqueOrThrow({
        where: {
          circleId_userId: { circleId: circle.id, userId: member.userId },
        },
      });
      expect(row).toMatchObject({
        leftAt: null,
        badge: null,
        role: 'SUPPORTER',
      });
    });

    it('a member leaves (me or their own id); the circle goes on', async () => {
      const owner = await newUser();
      const circle = await circleOf(owner);
      const [a, b] = await Promise.all([newUser(), newUser()]);
      await addMembers(circle.id, [a, b]);
      expect((await removeMember(a, circle.id, 'me')).status).toBe(204);
      expect((await removeMember(b, circle.id, b.userId)).status).toBe(204);
      expect(await activeIds(circle.id)).toEqual([owner.userId]);
      expectError(
        await removeMember(a, circle.id, 'me'),
        404,
        'CIRCLE_NOT_FOUND',
      );
    });

    it('when the owner leaves: the oldest admin takes over, else the oldest member; the last one out deletes the circle', async () => {
      const [owner, early, admin1, admin2] = await Promise.all([
        newUser('Owner'),
        newUser('Early'),
        newUser('Admin One'),
        newUser('Admin Two'),
      ]);
      const circle = await circleOf(owner);
      await addMembers(circle.id, [early]);
      await addMembers(circle.id, [admin1, admin2], CircleBadge.ADMIN);

      expect((await removeMember(owner, circle.id, 'me')).status).toBe(204);
      let seen = dataOf<Circle>(await getCircle(early, circle.id));
      expect(seen.members.map((m) => [m.id, m.badge])).toEqual([
        [early.userId, undefined],
        [admin1.userId, 'owner'],
        [admin2.userId, 'admin'],
      ]);
      expect(
        await prisma.inboxItem.findFirst({
          where: { userId: admin1.userId },
          select: { title: true, href: true },
        }),
      ).toEqual({
        title: `You now look after Owner's circle`,
        href: `/circles/${circle.id}`,
      });

      // The new owner leaves: the other admin, though Early joined first.
      await removeMember(admin1, circle.id, 'me');
      seen = dataOf<Circle>(await getCircle(early, circle.id));
      expect(seen.members.find((m) => m.badge === 'owner')?.id).toBe(
        admin2.userId,
      );

      // No admins left: the oldest member.
      await removeMember(admin2, circle.id, 'me');
      seen = dataOf<Circle>(await getCircle(early, circle.id));
      expect(seen.members).toEqual([
        expect.objectContaining({ id: early.userId, badge: 'owner' }),
      ]);

      // The last one out: the circle and its codes are gone.
      expect((await removeMember(early, circle.id, 'me')).status).toBe(204);
      expect(
        await prisma.circle.findUnique({ where: { id: circle.id } }),
      ).toBeNull();
      expect(
        await prisma.circleInvite.count({ where: { circleId: circle.id } }),
      ).toBe(0);
      expect(
        await prisma.circleMember.count({ where: { circleId: circle.id } }),
      ).toBe(0);
    });
  });

  describe('review fixes (Phase 4)', () => {
    /** Waits until some statement in this database is waiting for a lock. */
    const untilSomeoneWaits = async () => {
      for (let i = 0; i < 100; i++) {
        const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (row.n > 0n) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('nobody started waiting for a lock');
    };

    it('account deletion locks all its circles before telling a new owner, so a post waiting on that owner cannot deadlock it', async () => {
      const [leaver, heir] = await Promise.all([
        newUser('Leaver'),
        newUser('Heir'),
      ]);
      const [c1, c2] = [await circleOf(leaver), await circleOf(leaver)];
      await addMembers(c1.id, [heir]);
      await addMembers(c2.id, [heir]);
      // Circles are handed over in id order: the first one notifies the heir (their sync
      // lock), then the second is locked.
      const second = c1.id < c2.id ? c2.id : c1.id;

      // A post in the second circle: holds its row lock (FOR SHARE, as testimonies and
      // requests do), then needs the heir's sync lock (notify).
      let holding!: () => void;
      const held = new Promise<void>((r) => (holding = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const post = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Circle" WHERE id = ${second} FOR SHARE`;
          holding();
          await gate;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(heir.userId)}))`;
        },
        { timeout: 30_000 },
      );
      await held;

      const deletion = prisma.$transaction(
        (tx) => handOverCirclesOf(tx, leaver.userId),
        { timeout: 30_000 },
      );
      await untilSomeoneWaits(); // the deletion waits for the second circle
      release();

      // Before the fix the deletion held the heir's sync lock while waiting: Postgres
      // found a deadlock and failed one of them.
      const [posted, departed] = await Promise.allSettled([post, deletion]);
      expect(posted.status).toBe('fulfilled');
      expect(departed.status).toBe('fulfilled');
      for (const id of [c1.id, c2.id]) {
        const seen = dataOf<Circle>(await getCircle(heir, id));
        expect(seen.members).toEqual([
          expect.objectContaining({ id: heir.userId, badge: 'owner' }),
        ]);
      }
    });

    it('renaming re-reads the caller under the circle lock: an admin demoted after the guard ran is refused', async () => {
      const [owner, admin] = await Promise.all([
        newUser('Owner'),
        newUser('Admin'),
      ]);
      const circle = await circleOf(owner);
      await addMembers(circle.id, [admin], CircleBadge.ADMIN);
      const member = await prisma.circleMember.findFirstOrThrow({
        where: { circleId: circle.id, userId: admin.userId },
      });
      // What the guard saw a moment ago…
      const stale = {
        memberId: member.id,
        circleId: circle.id,
        userId: admin.userId,
        role: member.role,
        badge: CircleBadge.ADMIN,
      };
      // …and the owner takes the badge away before the update runs.
      await prisma.circleMember.update({
        where: { id: member.id },
        data: { badge: null },
      });
      await expect(
        app.get(CirclesService).update(stale, { name: 'Taken over' }),
      ).rejects.toMatchObject({ error: { code: 'CIRCLE_ADMIN_ONLY' } });
      expect(
        (await prisma.circle.findUniqueOrThrow({ where: { id: circle.id } }))
          .name,
      ).toBe(circle.name);
    });
  });

  describe('deleting a circle notifies the other members (4.4 wiring)', () => {
    it('makes an inbox item for each other member; the push respects Circle activity', async () => {
      const [owner, on, off, noDevice] = await Promise.all([
        newUser('Tobi'),
        newUser('On'),
        newUser('Off'),
        newUser('NoDevice'),
      ]);
      const circle = await circleOf(owner);
      await addMembers(circle.id, [on, off, noDevice]);
      await prisma.preferences.updateMany({
        where: { userId: { in: [on.userId, noDevice.userId, owner.userId] } },
        data: { notifyCircles: true },
      });
      // `off` keeps the default: Circle activity off.
      for (const u of [owner, on, off]) {
        await prisma.pushToken.create({
          data: {
            userId: u.userId,
            token: `ExponentPushToken[cm-${u.userId}]`,
            platform: 'IOS',
          },
        });
      }
      await prisma.pushOutbox.deleteMany({});
      fake.sent = [];

      const res = await http()
        .delete(`/v1/circles/${circle.id}`)
        .set(auth(owner));
      expect(res.status).toBe(204);

      for (const u of [on, off, noDevice]) {
        const items = await prisma.inboxItem.findMany({
          where: { userId: u.userId },
        });
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          title: `Tobi's circle was closed`,
          body: 'Tobi closed this circle. Your own streak and history are safe.',
          href: '/circles',
        });
      }
      expect(
        await prisma.inboxItem.count({ where: { userId: owner.userId } }),
      ).toBe(0);

      expect(await sender.sendDue()).toMatchObject({ sent: 1, skipped: 2 });
      expect(fake.sent.map((m) => m.to)).toEqual([
        `ExponentPushToken[cm-${on.userId}]`,
      ]);
      const statusOf = async (u: TestUser) =>
        (
          await prisma.pushOutbox.findFirstOrThrow({
            where: { userId: u.userId },
          })
        ).error;
      expect(await statusOf(off)).toBe('SWITCHED_OFF');
      expect(await statusOf(noDevice)).toBe('NO_DEVICE');
    });
  });

  describe('rate limits', () => {
    it(`look-up: ${INVITE_RATE_LIMITS.lookup.default.limit} an hour per user, from any IP`, async () => {
      const u = await newUser();
      const { limit } = INVITE_RATE_LIMITS.lookup.default;
      for (let i = 0; i < limit; i++) {
        expect((await lookup(u, 'LAMBA-0000')).status).toBe(404);
      }
      expectError(await lookup(u, 'LAMBA-0000'), 429, 'RATE_LIMITED');
    });

    it(`accept: ${INVITE_RATE_LIMITS.accept.default.limit} an hour per user`, async () => {
      const u = await newUser();
      const { limit } = INVITE_RATE_LIMITS.accept.default;
      for (let i = 0; i < limit; i++) {
        expect((await accept(u, 'LAMBA-0000')).status).toBe(404);
      }
      expectError(await accept(u, 'LAMBA-0000'), 429, 'RATE_LIMITED');
    });

    it(`look-up and accept: ${INVITE_IP_LIMIT.limit} an hour per IP, across accounts`, async () => {
      const ip = nextIp();
      const users = await Promise.all(
        Array.from({ length: 4 }, () => newUser()),
      );
      for (let i = 0; i < INVITE_IP_LIMIT.limit; i++) {
        const res = await lookup(users[i % users.length], 'LAMBA-0000', ip);
        expect(res.status).toBe(404);
      }
      const over = await lookup(users[3], 'LAMBA-0000', ip);
      expectError(over, 429, 'RATE_LIMITED');
      expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
      // Another IP is fine.
      expect((await lookup(users[3], 'LAMBA-0000')).status).toBe(404);

      const acceptIp = nextIp();
      const more = await Promise.all(
        Array.from({ length: 4 }, () => newUser()),
      );
      for (let i = 0; i < INVITE_IP_LIMIT.limit; i++) {
        const res = await accept(more[i % more.length], 'LAMBA-0000', 'doer', {
          ip: acceptIp,
        });
        expect(res.status).toBe(404);
      }
      expectError(
        await accept(more[3], 'LAMBA-0000', 'doer', { ip: acceptIp }),
        429,
        'RATE_LIMITED',
      );
    });
  });

  it('never sends an email address in any response', () => {
    expect(bodies.length).toBeGreaterThan(50);
    const all = bodies.join('\n');
    expect(all).not.toContain(DOMAIN);
    expect(all).not.toMatch(/"email"/);
  });
});
