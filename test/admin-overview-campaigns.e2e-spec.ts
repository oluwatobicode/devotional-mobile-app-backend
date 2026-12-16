import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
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
import {
  ActorType,
  CircleRole,
  EngagementSegment,
  StaffRole,
} from '../src/generated/prisma/enums';
import { CAMPAIGN_QUEUE } from '../src/jobs/campaign-sender.queue';
import { CampaignSenderJobModule } from '../src/jobs/campaign-sender.job';
import { ADMIN_CLOCK } from '../src/modules/admin/admin.clock';
import { OVERVIEW_CACHE_KEY } from '../src/modules/admin/overview/admin-overview.service';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { CampaignSenderModule } from '../src/modules/campaigns/campaign-sender.module';
import {
  CAMPAIGN_CLOCK,
  CampaignSenderService,
} from '../src/modules/campaigns/campaign-sender.service';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import * as notificationsService from '../src/modules/notifications/notifications.service';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import { PushSenderService } from '../src/modules/notifications/push-sender.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { userSyncLockKey } from '../src/prisma/user-sync-lock';
import { RedisService } from '../src/redis/redis.service';
import type {
  AdminCampaign,
  AdminCampaignDetail,
  AdminCampaignPage,
  AdminOverview,
  CampaignAudiencePreview,
} from '../src/types/admin-campaigns.types';
import { WorkerModule } from '../src/worker.module';

/**
 * Block 5.6: the staff overview (numbers on seeded data, staff left out, the 10-minute cache)
 * and staff campaigns (roles, drafts, the audience preview, schedule / send / cancel, the
 * sender: segments, opt-outs, suspended / deleted / staff skipped, no double send on a retry or
 * with two workers, cancel mid-run, the scheduled time on a pinned clock, delivery stats,
 * audit rows, and logs without emails or ids).
 *
 * This file owns the test database while it runs: it starts by removing every user, circle,
 * report and campaign left by other files, so its counts are exact.
 */

jest.setTimeout(180_000);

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

const DOMAIN = '@campaigns-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);
const MIN = 60_000;

class FakePushProvider extends PushProvider {
  sent: PushMessage[] = [];
  send(messages: PushMessage[]): Promise<PushTicket[]> {
    this.sent.push(...messages);
    return Promise.resolve(
      messages.map((_, i): PushTicket => ({ status: 'ok', id: `t-${i}` })),
    );
  }
  getReceipts(): Promise<Map<string, PushReceipt>> {
    return Promise.resolve(new Map<string, PushReceipt>());
  }
}

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const expectError = (res: request.Response, status: number, code: string) =>
  expect({
    status: res.status,
    code: (res.body as ErrorBody).error?.code,
  }).toEqual({ status, code });

type TestUser = { userId: string; access: string; email: string };

describe('Admin overview and campaigns (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sender: CampaignSenderService;
  let pushSender: PushSenderService;
  const fake = new FakePushProvider();
  let counter = 0;
  /** Every user id this file made: none may reach a log line. */
  const createdIds: string[] = [];
  /** Both the admin clock and the sender's clock. */
  let now = new Date();
  const clock = () => now;

  const http = () => request(app.getHttpServer());
  const auth = (u: { access: string }) => ({
    Authorization: `Bearer ${u.access}`,
  });
  const adminGet = (u: TestUser, path: string) =>
    http().get(`/v1/admin${path}`).set(auth(u));
  const adminPost = (u: TestUser, path: string, body: object = {}) =>
    http().post(`/v1/admin${path}`).set(auth(u)).send(body);
  const adminPatch = (u: TestUser, path: string, body: object) =>
    http().patch(`/v1/admin${path}`).set(auth(u)).send(body);

  async function newUser(
    opts: {
      staffRole?: StaffRole;
      createdAt?: Date;
      device?: 'IOS' | 'ANDROID' | null;
      segment?: EngagementSegment;
      streak?: number;
      announcements?: boolean;
      suspended?: boolean;
      session?: boolean;
    } = {},
  ): Promise<TestUser> {
    const n = ++counter;
    const email = `u-${n}-${RUN}${DOMAIN}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(app.get(CryptoService), {
          email,
          name: `Person ${n}`,
          passwordHash: await hashPassword(PASSWORD),
        }),
        staffRole: opts.staffRole ?? null,
        suspendedAt: opts.suspended ? new Date() : null,
        ...(opts.createdAt && { createdAt: opts.createdAt }),
      },
    });
    createdIds.push(user.id);
    if (opts.device !== null) {
      await prisma.pushToken.create({
        data: {
          userId: user.id,
          token: `ExponentPushToken[c${n}-${RUN}]`,
          platform: opts.device ?? 'IOS',
        },
      });
    }
    if (opts.segment) {
      await prisma.userEngagement.create({
        data: {
          userId: user.id,
          segment: opts.segment,
          streak: opts.streak ?? 0,
          tracksUsed: [],
        },
      });
    }
    if (opts.announcements === false) {
      await prisma.preferences.update({
        where: { userId: user.id },
        data: { notifyAnnouncements: false },
      });
    }
    let access = '';
    if (opts.session) {
      access = (
        await app.get(AuthService).startSession(user, { platform: 'ios' })
      ).accessToken;
    }
    return { userId: user.id, access, email };
  }

  async function newStaff(role: StaffRole): Promise<TestUser> {
    const user = await newUser({ staffRole: role, device: null });
    const { sessionId } = await app
      .get(SessionService)
      .create(user.userId, {}, new Date(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    const { accessToken } = await app
      .get(AccessTokenService)
      .sign({ userId: user.userId, sessionId }, new Date(), 'admin');
    return { ...user, access: accessToken };
  }

  /** Removes everything this file counts, whoever left it. */
  const wipe = async () => {
    await prisma.campaign.deleteMany({});
    await prisma.report.deleteMany({});
    await prisma.circle.deleteMany({});
    await prisma.pushOutbox.deleteMany({});
    await prisma.user.deleteMany({});
    await prisma.auditLog.deleteMany({
      where: { action: { startsWith: 'campaign.' } },
    });
  };

  let superAdmin: TestUser;
  let editor: TestUser;
  let moderator: TestUser;
  let support: TestUser;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, CampaignSenderModule, PushSenderModule],
    })
      .overrideProvider(PushProvider)
      .useValue(fake)
      .overrideProvider(ADMIN_CLOCK)
      .useValue(clock)
      .overrideProvider(CAMPAIGN_CLOCK)
      .useValue(clock)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    sender = app.get(CampaignSenderService);
    pushSender = app.get(PushSenderService);
    await wipe();
    superAdmin = await newStaff(StaffRole.SUPER_ADMIN);
    editor = await newStaff(StaffRole.CONTENT_EDITOR);
    moderator = await newStaff(StaffRole.MODERATOR);
    support = await newStaff(StaffRole.SUPPORT);
  });

  afterAll(async () => {
    if (prisma) await wipe();
    await redis?.client.flushdb();
    await app?.close();
  });

  // ─── Overview ──

  describe('GET /v1/admin/overview', () => {
    /** Noon in Lagos today (11:00 UTC), so minutes added never cross midnight. */
    const noon = new Date(`${localToday('Africa/Lagos')}T11:00:00.000Z`);
    const today = localToday('Africa/Lagos', noon);
    const daysAgo = (n: number) => new Date(noon.getTime() - n * 86_400_000);
    const day = (n: number) => localDateToDb(addDays(today, -n));

    it('counts seeded data, leaves staff out, and caches for 10 minutes', async () => {
      now = noon;
      await redis.client.del(OVERVIEW_CACHE_KEY);

      // People (the four staff from beforeAll are already there and never counted).
      const a = await newUser({
        createdAt: noon,
        segment: 'NEW',
        streak: 3,
      });
      const b = await newUser({ createdAt: noon });
      const c = await newUser({ createdAt: daysAgo(5), segment: 'NEW' });
      const d = await newUser({
        createdAt: daysAgo(20),
        segment: 'ACTIVE',
        streak: 2,
      });
      const e = await newUser({ createdAt: daysAgo(40), segment: 'LAPSED' });
      await newUser({
        createdAt: daysAgo(40),
        segment: 'INACTIVE',
        suspended: true,
      });
      const staff = await newUser({
        staffRole: StaffRole.MODERATOR,
        createdAt: noon,
        segment: 'ACTIVE',
        streak: 9,
      });

      // Ticked days: a today (two tracks), c 3 days ago, d 20 days ago, e 45 days ago (out).
      const tick = (u: TestUser, n: number, track: 'BIBLE' | 'PRAYER') =>
        prisma.dayTrack.create({
          data: {
            id: randomUUID(),
            userId: u.userId,
            localDate: day(n),
            track,
            doneAt: daysAgo(n),
          },
        });
      await tick(a, 0, 'BIBLE');
      await tick(a, 0, 'PRAYER');
      await tick(c, 3, 'PRAYER');
      await tick(d, 20, 'BIBLE');
      await tick(e, 45, 'BIBLE');
      await tick(staff, 0, 'PRAYER');

      // Prayer: a 15 min today, c 20 min 10 days ago, an unfinished one, staff's not counted.
      const pray = (u: TestUser, n: number, minutes: number, done = true) =>
        prisma.prayerSession.create({
          data: {
            id: randomUUID(),
            userId: u.userId,
            localDate: day(n),
            minutes,
            pointCount: 0,
            startedAt: daysAgo(n),
            finishedAt: done ? daysAgo(n) : null,
          },
        });
      await pray(a, 0, 15);
      await pray(c, 10, 20);
      await pray(b, 1, 30, false);
      await pray(staff, 0, 60);

      // Circles: a's is active (a ticked today), d's isn't (20 days), one closed.
      const circle = async (members: TestUser[], closed = false) => {
        const row = await prisma.circle.create({
          data: {
            name: `Circle ${RUN}`,
            type: 'GROUP',
            maxMembers: 12,
            deletedAt: closed ? noon : null,
          },
        });
        for (const m of members) {
          await prisma.circleMember.create({
            data: { circleId: row.id, userId: m.userId, role: CircleRole.DOER },
          });
        }
        return row;
      };
      const active = await circle([a, b]);
      await circle([d]);
      await circle([a], true);

      // Two open reports on one circle, one dismissed.
      for (const [u, status] of [
        [b, 'OPEN'],
        [c, 'OPEN'],
        [d, 'DISMISSED'],
      ] as const) {
        await prisma.report.create({
          data: {
            reporterId: u.userId,
            targetType: 'CIRCLE',
            targetId: active.id,
            reason: 'spam',
            status,
          },
        });
      }

      const res = await adminGet(support, '/overview');
      expect(res.status).toBe(200);
      const o = dataOf<AdminOverview>(res);
      expect(o).toMatchObject({
        cached: false,
        computedAt: noon.toISOString(),
        timezone: 'Africa/Lagos',
        today,
        users: {
          total: 6,
          suspended: 1,
          new: { today: 2, days7: 3, days30: 4 },
        },
        active: { today: 1, days7: 2, days30: 3 },
        segments: {
          // b has no engagement row yet: NEW.
          counts: { NEW: 3, ACTIVE: 1, SLIPPING: 0, INACTIVE: 1, LAPSED: 1 },
          total: 6,
        },
        streaks: { going: 2 },
        circles: { total: 2, active: 1 },
        prayer: {
          days7: { sessions: 1, minutes: 15 },
          days30: { sessions: 2, minutes: 35 },
        },
        reports: { open: 2, openItems: 1 },
      });
      expect(o.series).toHaveLength(30);
      expect(o.series[29]).toEqual({ day: today, signups: 2, active: 1 });
      expect(o.series[0].day).toBe(addDays(today, -29));
      expect(o.series.find((s) => s.day === addDays(today, -5))).toEqual({
        day: addDays(today, -5),
        signups: 1,
        active: 0,
      });
      expect(o.series.find((s) => s.day === addDays(today, -3))?.active).toBe(
        1,
      );
      expect(o.series.reduce((n, s) => n + s.signups, 0)).toBe(4);

      // Within 10 minutes: the cached copy, even though a new person signed up.
      await newUser({ createdAt: noon });
      now = new Date(noon.getTime() + 9 * MIN);
      const again = dataOf<AdminOverview>(await adminGet(editor, '/overview'));
      expect(again.cached).toBe(true);
      expect(again.computedAt).toBe(noon.toISOString());
      expect(again.users.total).toBe(6);

      // After 10 minutes: worked out again.
      now = new Date(noon.getTime() + 10 * MIN);
      const later = dataOf<AdminOverview>(
        await adminGet(moderator, '/overview'),
      );
      expect(later.cached).toBe(false);
      expect(later.computedAt).toBe(now.toISOString());
      expect(later.users.total).toBe(7);
      expect(later.users.new.today).toBe(3);
      expect(await redis.client.pttl(OVERVIEW_CACHE_KEY)).toBeGreaterThan(
        9 * MIN,
      );

      // Any staff member; never an app token.
      const appUser = await newUser({ session: true });
      expectError(
        await http().get('/v1/admin/overview').set(auth(appUser)),
        401,
        'UNAUTHORIZED',
      );

      // Leave the next tests a clean slate.
      await prisma.user.deleteMany({
        where: {
          email: { endsWith: DOMAIN },
          staffRole: null,
        },
      });
      await prisma.user.delete({ where: { id: staff.userId } });
      await prisma.circle.deleteMany({});
      await redis.client.del(OVERVIEW_CACHE_KEY);
    });
  });

  // ─── Campaigns ──

  const draft = (body: object = {}) => ({
    title: `Advent starts Sunday ${RUN}`,
    body: 'Join 21 days of prayer with your circle.',
    channel: 'PUSH_AND_INBOX',
    deepLink: '/circles/challenges',
    ...body,
  });

  async function createCampaign(body: object = {}): Promise<AdminCampaign> {
    const res = await adminPost(editor, '/campaigns', draft(body));
    expect(res.status).toBe(201);
    return dataOf<AdminCampaign>(res);
  }

  const detail = async (id: string) =>
    dataOf<AdminCampaignDetail>(await adminGet(superAdmin, `/campaigns/${id}`));

  const recipientsOf = (campaignId: string) =>
    prisma.campaignRecipient.findMany({ where: { campaignId } });

  /** Ticks until the campaign stops changing (or is SENT). */
  async function runUntilDone(id: string, ticks = 50): Promise<void> {
    for (let i = 0; i < ticks; i++) {
      await sender.tick();
      const c = await prisma.campaign.findUniqueOrThrow({ where: { id } });
      if (c.status === 'SENT' || c.status === 'CANCELLED') return;
    }
  }

  const campaignItems = (campaignId: string, userId: string) =>
    prisma.pushOutbox.count({
      where: { userId, batchKey: `campaign:${campaignId}` },
    });

  beforeEach(async () => {
    // A minute ahead of the database's clock: people a test makes (created "now" by Postgres)
    // joined before a campaign it starts, as in real life.
    now = new Date(Date.now() + MIN);
    fake.sent = [];
    // Each test's audience is only its own people (the four staff stay).
    const keep = [superAdmin, editor, moderator, support].map((s) => s.userId);
    await prisma.user.deleteMany({
      where: { email: { endsWith: DOMAIN }, id: { notIn: keep } },
    });
  });

  describe('roles', () => {
    it('content editors draft, preview and cancel; only super admins schedule and send', async () => {
      // Moderators and support: nothing.
      expectError(
        await adminGet(moderator, '/campaigns'),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expectError(
        await adminPost(support, '/campaigns', draft()),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      const c = await createCampaign();
      expect(c).toMatchObject({
        status: 'DRAFT',
        channel: 'PUSH_AND_INBOX',
        deepLink: '/circles/challenges',
        audience: {
          segments: [],
          platforms: [],
          includeStaff: false,
          staffOnly: false,
        },
        createdBy: { id: editor.userId },
      });
      expectError(
        await adminPost(editor, `/campaigns/${c.id}/send`),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expectError(
        await adminPost(editor, `/campaigns/${c.id}/schedule`, {
          at: new Date(now.getTime() + 60 * MIN).toISOString(),
        }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expect(
        (await adminGet(editor, `/campaigns/${c.id}/audience`)).status,
      ).toBe(200);
      const cancelled = await adminPost(editor, `/campaigns/${c.id}/cancel`);
      expect(cancelled.status).toBe(200);
      expect(dataOf<AdminCampaignDetail>(cancelled)).toMatchObject({
        status: 'CANCELLED',
        cancelledBy: { id: editor.userId },
      });
      // Nothing audited for the refusals.
      const rows = await prisma.auditLog.findMany({
        where: { targetId: c.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(rows.map((r) => r.action)).toEqual([
        'campaign.create',
        'campaign.cancel',
      ]);
    });

    it('staff-only test sends: content editors may send them; only to staff; a scheduled campaign keeps its release rights', async () => {
      const member = await newUser({ segment: 'ACTIVE' });
      const later = () => new Date(now.getTime() + 60 * MIN).toISOString();

      // A staff-only draft: a content editor may send it, a moderator still can't touch it.
      const test = await createCampaign({ audience: { staffOnly: true } });
      expect(test.audience).toMatchObject({ staffOnly: true });
      const preview = dataOf<CampaignAudiencePreview>(
        await adminGet(editor, `/campaigns/${test.id}/audience`),
      );
      expect(preview.total).toBe(4); // the four staff of this file
      expectError(
        await adminPost(moderator, `/campaigns/${test.id}/send`),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expect(
        (await adminPost(editor, `/campaigns/${test.id}/send`)).status,
      ).toBe(200);
      await runUntilDone(test.id);
      const rows = await recipientsOf(test.id);
      expect(rows.map((r) => r.userId).sort()).toEqual(
        [superAdmin, editor, moderator, support].map((u) => u.userId).sort(),
      );
      expect(await campaignItems(test.id, member.userId)).toBe(0);
      expect(
        await prisma.inboxItem.count({ where: { userId: member.userId } }),
      ).toBe(0);
      await app
        .get<Queue>(getQueueToken(CAMPAIGN_QUEUE))
        .remove('campaign-sender-run-now')
        .catch(() => undefined);

      // An editor scheduling a staff-only test can't widen it to everyone afterwards.
      const test2 = await createCampaign({ audience: { staffOnly: true } });
      expect(
        (
          await adminPost(editor, `/campaigns/${test2.id}/schedule`, {
            at: later(),
          })
        ).status,
      ).toBe(200);
      expectError(
        await adminPatch(editor, `/campaigns/${test2.id}`, {
          audience: { staffOnly: false },
        }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      expect(
        (
          await adminPatch(editor, `/campaigns/${test2.id}`, {
            title: 'Test 2',
          })
        ).status,
      ).toBe(200);

      // A campaign a super admin scheduled for everyone: content editors can't rewrite it.
      const real = await createCampaign();
      expectError(
        await adminPost(editor, `/campaigns/${real.id}/schedule`, {
          at: later(),
        }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      await adminPost(superAdmin, `/campaigns/${real.id}/schedule`, {
        at: later(),
      }).expect(200);
      expectError(
        await adminPatch(editor, `/campaigns/${real.id}`, { body: 'Changed' }),
        403,
        'STAFF_ROLE_REQUIRED',
      );
      // Narrowing it to staff only is allowed (it then reaches nobody else).
      const narrowed = await adminPatch(editor, `/campaigns/${real.id}`, {
        audience: { staffOnly: true },
      });
      expect(narrowed.status).toBe(200);
      expect(dataOf<AdminCampaign>(narrowed).audience.staffOnly).toBe(true);
      // Refusals wrote no audit rows.
      expect(
        (
          await prisma.auditLog.findMany({
            where: { targetId: real.id },
            orderBy: { createdAt: 'asc' },
          })
        ).map((r) => r.action),
      ).toEqual(['campaign.create', 'campaign.schedule', 'campaign.update']);

      // Leave nothing scheduled for later tests.
      for (const c of [test2, real]) {
        await adminPost(superAdmin, `/campaigns/${c.id}/cancel`).expect(200);
      }
    });

    it('validates drafts and deep links; unknown and malformed ids are 404', async () => {
      const bad = async (body: object) =>
        expectError(
          await adminPost(editor, '/campaigns', draft(body)),
          400,
          'VALIDATION_FAILED',
        );
      await bad({ deepLink: 'https://example.com/phish' });
      await bad({ deepLink: '/settings/delete-confirm' });
      await bad({ channel: 'EMAIL' });
      await bad({ title: '' });
      await bad({ audience: { segments: ['EVERYONE'] } });
      expectError(
        await adminGet(editor, `/campaigns/${randomUUID()}`),
        404,
        'CAMPAIGN_NOT_FOUND',
      );
      expectError(
        await adminGet(editor, '/campaigns/not-an-id'),
        404,
        'CAMPAIGN_NOT_FOUND',
      );
    });
  });

  describe('lifecycle', () => {
    it('draft, edit, preview, schedule at a pinned time, send, stats, audit', async () => {
      const inactive = await newUser({ segment: 'INACTIVE' });
      const lapsed = await newUser({ segment: 'LAPSED' });
      const android = await newUser({ segment: 'INACTIVE', device: 'ANDROID' });
      const noDevice = await newUser({ segment: 'INACTIVE', device: null });
      const optedOut = await newUser({
        segment: 'INACTIVE',
        announcements: false,
      });
      const suspended = await newUser({
        segment: 'INACTIVE',
        suspended: true,
      });
      const active = await newUser({ segment: 'ACTIVE' });
      const fresh = await newUser(); // no engagement row: NEW

      const c = await createCampaign({ audience: { segments: ['NEW'] } });
      const edited = await adminPatch(editor, `/campaigns/${c.id}`, {
        title: 'We miss you',
        audience: { segments: ['INACTIVE', 'LAPSED'] },
      });
      expect(edited.status).toBe(200);
      expect(dataOf<AdminCampaign>(edited)).toMatchObject({
        title: 'We miss you',
        audience: { segments: ['INACTIVE', 'LAPSED'] },
      });

      // Preview: the segment audience, with who would be skipped.
      const preview = dataOf<CampaignAudiencePreview>(
        await adminGet(editor, `/campaigns/${c.id}/audience`),
      );
      expect(preview).toMatchObject({
        total: 6,
        suspended: 1,
        optedOut: 1,
        withDevice: 5,
        reachable: 4,
        channel: 'PUSH_AND_INBOX',
      });
      const pushOnly = dataOf<CampaignAudiencePreview>(
        await adminPost(editor, '/campaigns/audience', {
          audience: { segments: ['INACTIVE'], platforms: ['ANDROID'] },
          channel: 'PUSH',
        }),
      );
      expect(pushOnly).toMatchObject({ total: 1, reachable: 1 });
      const all = dataOf<CampaignAudiencePreview>(
        await adminPost(editor, '/campaigns/audience', { audience: {} }),
      );
      expect(all.total).toBe(8); // staff left out
      expect(
        dataOf<CampaignAudiencePreview>(
          await adminPost(editor, '/campaigns/audience', {
            audience: { includeStaff: true },
          }),
        ).total,
      ).toBe(12);

      // Schedule: past or too far refused; an hour from now accepted.
      expectError(
        await adminPost(superAdmin, `/campaigns/${c.id}/schedule`, {
          at: new Date(now.getTime() - MIN).toISOString(),
        }),
        400,
        'CAMPAIGN_TIME_INVALID',
      );
      expectError(
        await adminPost(superAdmin, `/campaigns/${c.id}/schedule`, {
          at: new Date(now.getTime() + 91 * 86_400_000).toISOString(),
        }),
        400,
        'CAMPAIGN_TIME_INVALID',
      );
      const at = new Date(now.getTime() + 60 * MIN);
      const scheduled = await adminPost(
        superAdmin,
        `/campaigns/${c.id}/schedule`,
        { at: at.toISOString() },
      );
      expect(dataOf<AdminCampaign>(scheduled)).toMatchObject({
        status: 'SCHEDULED',
        scheduledAt: at.toISOString(),
      });

      // Not yet due: the worker leaves it.
      now = new Date(at.getTime() - 1000);
      expect((await sender.tick()).started).toBe(0);
      expect((await detail(c.id)).status).toBe('SCHEDULED');

      // Due: two workers tick at once, it starts once.
      now = at;
      await Promise.all([sender.tick(), sender.tick()]);
      await runUntilDone(c.id);
      const starts = await prisma.auditLog.count({
        where: { action: 'campaign.start', targetId: c.id },
      });
      expect(starts).toBe(1);

      const d = await detail(c.id);
      expect(d.status).toBe('SENT');
      expect(d.startedAt).toBe(at.toISOString());
      expect(d.stats).toMatchObject({
        recipients: 6,
        expanded: true,
        pending: 0,
        sent: 4,
        skipped: 2,
        failed: 0,
        skippedBy: { OPTED_OUT: 1, SUSPENDED: 1 },
        // noDevice got the inbox item only.
        push: { queued: 3, waiting: 3 },
        inbox: { made: 4, read: 0 },
      });

      // Who got what.
      const rows = await recipientsOf(c.id);
      const statusOf = (u: TestUser) =>
        rows.find((r) => r.userId === u.userId)?.status;
      expect(statusOf(inactive)).toBe('SENT');
      expect(statusOf(lapsed)).toBe('SENT');
      expect(statusOf(android)).toBe('SENT');
      expect(statusOf(noDevice)).toBe('SENT');
      expect(statusOf(optedOut)).toBe('SKIPPED');
      expect(statusOf(suspended)).toBe('SKIPPED');
      expect(statusOf(active)).toBeUndefined();
      expect(statusOf(fresh)).toBeUndefined();
      expect(await campaignItems(c.id, noDevice.userId)).toBe(0);

      // The inbox item and push the app receives.
      const item = await prisma.inboxItem.findFirstOrThrow({
        where: { userId: inactive.userId, title: 'We miss you' },
      });
      expect(item).toMatchObject({
        body: 'Join 21 days of prayer with your circle.',
        href: '/circles/challenges',
        icon: null,
        kind: null,
      });
      expect(item.id).toMatch(/^srv-/);

      // The push worker sends them; one turned News from Lamba off in between.
      await prisma.preferences.update({
        where: { userId: lapsed.userId },
        data: { notifyAnnouncements: false },
      });
      await pushSender.sendDue(new Date(now.getTime() + 1000));
      const toInactive = fake.sent.find(
        (m) =>
          (m.data as { inboxItem?: { id: string } } | undefined)?.inboxItem
            ?.id === item.id,
      );
      expect(toInactive).toMatchObject({
        title: 'We miss you',
        body: 'Join 21 days of prayer with your circle.',
        channelId: 'reminders',
        data: {
          url: '/circles/challenges',
          inboxItem: { id: item.id, href: '/circles/challenges' },
        },
      });
      expect(fake.sent).toHaveLength(2);
      const after = await detail(c.id);
      expect(after.stats.push).toMatchObject({
        queued: 3,
        waiting: 0,
        delivered: 2,
        skipped: 1,
      });

      // A finished campaign can't be edited, sent or cancelled.
      expectError(
        await adminPatch(editor, `/campaigns/${c.id}`, { title: 'x' }),
        409,
        'CAMPAIGN_NOT_EDITABLE',
      );
      expectError(
        await adminPost(superAdmin, `/campaigns/${c.id}/send`),
        409,
        'CAMPAIGN_NOT_EDITABLE',
      );
      expectError(
        await adminPost(editor, `/campaigns/${c.id}/cancel`),
        409,
        'CAMPAIGN_FINISHED',
      );

      // Audit: every staff write in order, then the worker's own rows.
      const audit = await prisma.auditLog.findMany({
        where: { targetId: c.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(audit.map((r) => [r.action, r.actorType, r.actorId])).toEqual([
        ['campaign.create', ActorType.STAFF, editor.userId],
        ['campaign.update', ActorType.STAFF, editor.userId],
        ['campaign.schedule', ActorType.STAFF, superAdmin.userId],
        ['campaign.start', ActorType.SYSTEM, null],
        ['campaign.finish', ActorType.SYSTEM, null],
      ]);
      expect(audit[1].meta).toMatchObject({
        changed: ['audience', 'title'],
      });
      expect(audit[4].meta).toMatchObject({ sent: 4, skipped: 2 });

      // Listed, newest first, with a status filter.
      const list = dataOf<AdminCampaignPage>(
        await adminGet(editor, '/campaigns?status=SENT'),
      );
      expect(list.items.map((i) => i.id)).toContain(c.id);
      expect(list.items.every((i) => i.status === 'SENT')).toBe(true);
    });

    it('send now: push only skips people without a device; deleted and staff are skipped', async () => {
      const withPhone = await newUser({ segment: 'SLIPPING' });
      const noPhone = await newUser({ segment: 'SLIPPING', device: null });
      const goner = await newUser({ segment: 'SLIPPING' });
      const promoted = await newUser({ segment: 'SLIPPING' });

      const c = await createCampaign({
        channel: 'PUSH',
        deepLink: null,
        audience: { segments: ['SLIPPING'] },
      });
      const sent = await adminPost(superAdmin, `/campaigns/${c.id}/send`);
      expect(sent.status).toBe(200);
      expect(dataOf<AdminCampaign>(sent)).toMatchObject({
        status: 'SCHEDULED',
        scheduledAt: now.toISOString(),
      });
      // A run-now job was queued for the worker.
      const queue = app.get<Queue>(getQueueToken(CAMPAIGN_QUEUE));
      expect(await queue.getJob('campaign-sender-run-now')).toBeTruthy();

      // Expand only (no budget), then the account goes and another becomes staff.
      await sender.tick({ perTick: 0 });
      expect(await recipientsOf(c.id)).toHaveLength(4);
      await prisma.user.delete({ where: { id: goner.userId } });
      await prisma.user.update({
        where: { id: promoted.userId },
        data: { staffRole: StaffRole.SUPPORT },
      });
      await runUntilDone(c.id);

      const d = await detail(c.id);
      expect(d.status).toBe('SENT');
      expect(d.stats).toMatchObject({
        recipients: 4,
        sent: 1,
        skipped: 3,
        skippedBy: { NO_DEVICE: 1, DELETED: 1, STAFF: 1 },
        push: { queued: 1 },
        inbox: { made: 0 },
      });
      expect(
        await prisma.inboxItem.count({ where: { userId: withPhone.userId } }),
      ).toBe(0);
      expect(await campaignItems(c.id, noPhone.userId)).toBe(0);
      // Deleted user's row stays, without the id.
      const rows = await recipientsOf(c.id);
      expect(rows.filter((r) => r.userId === null)).toHaveLength(1);

      // The payload of a push-only campaign: no inbox item, opens Today.
      await pushSender.sendDue(new Date(now.getTime() + 1000));
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0].data).toEqual({ url: '/' });
      await queue.remove('campaign-sender-run-now').catch(() => undefined);
    });
  });

  describe('exactly once', () => {
    it('a failed page is retried without sending twice', async () => {
      const people = await Promise.all(
        Array.from({ length: 5 }, () => newUser({ segment: 'LAPSED' })),
      );
      const c = await createCampaign({ audience: { segments: ['LAPSED'] } });
      await adminPost(superAdmin, `/campaigns/${c.id}/send`);

      // The first page fails after notify made its rows: all of it rolls back.
      const real = notificationsService.notify;
      const spy = jest
        .spyOn(notificationsService, 'notify')
        .mockImplementationOnce(async (tx, input) => {
          await real(tx, input);
          throw new Error('worker died');
        });
      await expect(sender.tick({ deliverPage: 3 })).rejects.toThrow(
        'worker died',
      );
      spy.mockRestore();
      expect(
        await prisma.campaignRecipient.count({
          where: { campaignId: c.id, status: 'SENT' },
        }),
      ).toBe(0);
      expect(
        await prisma.pushOutbox.count({
          where: { batchKey: `campaign:${c.id}` },
        }),
      ).toBe(0);

      await runUntilDone(c.id);
      for (const p of people) {
        expect(await campaignItems(c.id, p.userId)).toBe(1);
        expect(
          await prisma.inboxItem.count({ where: { userId: p.userId } }),
        ).toBe(1);
      }
      expect((await detail(c.id)).stats).toMatchObject({
        recipients: 5,
        sent: 5,
      });
    });

    it('two workers share a big campaign without sending anyone twice', async () => {
      const people = await Promise.all(
        Array.from({ length: 23 }, () => newUser({ segment: 'SLIPPING' })),
      );
      const c = await createCampaign({ audience: { segments: ['SLIPPING'] } });
      await adminPost(superAdmin, `/campaigns/${c.id}/send`);

      const other = new CampaignSenderService(prisma, clock, {
        expandPage: 4,
        deliverPage: 3,
        perTick: 9,
      });
      const limits = { expandPage: 4, deliverPage: 3, perTick: 9 };
      for (let i = 0; i < 10; i++) {
        await Promise.all([sender.tick(limits), other.tick()]);
      }
      const d = await detail(c.id);
      expect(d.status).toBe('SENT');
      expect(d.stats).toMatchObject({ recipients: 23, sent: 23, pending: 0 });
      for (const p of people) {
        expect(await campaignItems(c.id, p.userId)).toBe(1);
      }
      expect(
        await prisma.inboxItem.count({
          where: { userId: { in: people.map((p) => p.userId) } },
        }),
      ).toBe(23);
      expect(
        await prisma.auditLog.count({
          where: { action: 'campaign.finish', targetId: c.id },
        }),
      ).toBe(1);
    });
    it('a page takes its sync locks in one sorted order (no deadlock with a circle notify)', async () => {
      // Two people in different notify groups (a device → push and inbox; none → inbox
      // only), with the higher id first in the page, so the old group-by-group locking
      // took the higher id's lock first.
      const a = await newUser({ segment: 'SLIPPING' });
      const b = await newUser({ segment: 'SLIPPING', device: null });
      const [low, high] = [a.userId, b.userId].sort();
      const c = await createCampaign({ audience: { segments: ['SLIPPING'] } });
      await adminPost(superAdmin, `/campaigns/${c.id}/send`);
      await sender.tick({ perTick: 0 }); // expand only
      await prisma.campaignRecipient.update({
        where: { campaignId_userId: { campaignId: c.id, userId: high } },
        data: { id: `r1-${RUN}` },
      });
      await prisma.campaignRecipient.update({
        where: { campaignId_userId: { campaignId: c.id, userId: low } },
        data: { id: `r2-${RUN}` },
      });

      // Another transaction locks both, sorted, as `notify` does (e.g. a circle activity
      // push to both), holding the lower one while the page starts.
      const lock = (
        tx: { $executeRaw: PrismaService['$executeRaw'] },
        id: string,
      ) =>
        tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(id)}))`;
      let lowHeld!: () => void;
      const holding = new Promise<void>((r) => (lowHeld = r));
      const other = prisma.$transaction(
        async (tx) => {
          await lock(tx, low);
          lowHeld();
          await new Promise((r) => setTimeout(r, 500));
          await lock(tx, high);
        },
        { timeout: 20_000 },
      );
      await holding;
      const page = sender.tick();
      await expect(Promise.all([other, page])).resolves.toBeDefined();

      await runUntilDone(c.id);
      expect((await detail(c.id)).stats).toMatchObject({
        recipients: 2,
        sent: 2,
      });
    });
  });

  describe('cancel', () => {
    it('mid-run: the rest are skipped, waiting pushes stopped, nothing more sent', async () => {
      const people = await Promise.all(
        Array.from({ length: 6 }, () => newUser({ segment: 'ACTIVE' })),
      );
      const c = await createCampaign({ audience: { segments: ['ACTIVE'] } });
      await adminPost(superAdmin, `/campaigns/${c.id}/send`);
      await sender.tick({ perTick: 2, deliverPage: 2 });
      expect((await detail(c.id)).stats).toMatchObject({
        recipients: 6,
        sent: 2,
        pending: 4,
      });

      const res = await adminPost(editor, `/campaigns/${c.id}/cancel`);
      expect(res.status).toBe(200);
      const d = dataOf<AdminCampaignDetail>(res);
      expect(d.status).toBe('CANCELLED');
      expect(d.stats).toMatchObject({
        sent: 2,
        pending: 0,
        skipped: 4,
        skippedBy: { CANCELLED: 4 },
        push: { queued: 2, waiting: 0, skipped: 2 },
      });
      const row = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'campaign.cancel', targetId: c.id },
      });
      expect(row.meta).toMatchObject({
        from: 'SENDING',
        recipientsStopped: 4,
        pushesStopped: 2,
      });

      await runUntilDone(c.id, 3);
      await pushSender.sendDue(new Date(now.getTime() + 1000));
      expect(fake.sent.filter((m) => m.title.includes(RUN))).toHaveLength(0);
      const got = await prisma.inboxItem.count({
        where: { userId: { in: people.map((p) => p.userId) } },
      });
      expect(got).toBe(2);
      expect((await detail(c.id)).status).toBe('CANCELLED');
    });

    it('a scheduled campaign cancelled before its time never starts', async () => {
      await newUser({ segment: 'INACTIVE' });
      const c = await createCampaign({ audience: { segments: ['INACTIVE'] } });
      const at = new Date(now.getTime() + 5 * MIN);
      await adminPost(superAdmin, `/campaigns/${c.id}/schedule`, {
        at: at.toISOString(),
      });
      await adminPost(editor, `/campaigns/${c.id}/cancel`);
      now = new Date(at.getTime() + MIN);
      await sender.tick();
      const d = await detail(c.id);
      expect(d.status).toBe('CANCELLED');
      expect(d.startedAt).toBeNull();
      expect(d.stats.recipients).toBe(0);
    });
  });

  describe('worker and logs', () => {
    it('WorkerModule runs the campaign sender', () => {
      const imports = Reflect.getMetadata('imports', WorkerModule) as unknown[];
      expect(imports).toContain(CampaignSenderJobModule);
    });

    it('logs counts only: no email, no recipient id, no campaign text', () => {
      const text = logLines.join('');
      expect(text).toContain('Campaigns: started');
      expect(text).not.toContain(DOMAIN);
      expect(text).not.toContain('Join 21 days of prayer');
      expect(text).not.toContain('We miss you');
      for (const id of createdIds) expect(text).not.toContain(id);
    });
  });
});
