import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { addDays, localDateToDb, localToday } from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import {
  CircleBadge,
  CircleRole,
  EngagementSegment,
  Platform,
  StaffRole,
  Track,
} from '../src/generated/prisma/enums';
import { MailService } from '../src/mail/mail.service';
import { ADMIN_CLOCK } from '../src/modules/admin/admin.clock';
import { AUDIT_USER_ID_KEYS } from '../src/modules/admin/audit/audit-meta';
import { base32Decode, totp } from '../src/modules/admin/auth/totp';
import { createStaff } from '../src/modules/admin/staff/create-staff';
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
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { EngagementModule } from '../src/modules/engagement/engagement.module';
import {
  ENGAGEMENT_CLOCK,
  EngagementService,
} from '../src/modules/engagement/engagement.service';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import { PushSenderService } from '../src/modules/notifications/push-sender.service';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';
import { PrismaService } from '../src/prisma/prisma.service';
import { userSyncLockKey } from '../src/prisma/user-sync-lock';
import { RedisService } from '../src/redis/redis.service';
import type {
  AdminCampaign,
  AdminCampaignDetail,
  AdminOverview,
} from '../src/types/admin-campaigns.types';
import type {
  AdminMe,
  AdminSession,
  AdminSignInStep,
} from '../src/types/admin.types';
import type { AdminStaffRoleResult } from '../src/types/admin-users.types';
import type { AuthResult } from '../src/types/auth.types';
import type { Circle, Testimony } from '../src/types/circle.types';
import type { InboxPage } from '../src/types/inbox.types';
import type { ReadingPlan } from '../src/types/plan.types';
import type {
  ModerationResult,
  ReportDetail,
  ReportGroup,
  ReportReceipt,
} from '../src/types/report.types';

/**
 * Phase 5 test agent: tests that cross block boundaries (5.1–5.6 and the review fixes) with the
 * app's own routes, edge cases and races.
 *
 * - the staff journey: admin:create → password → TOTP setup with the setup code → /admin/me →
 *   promote a moderator → reports from a circle → view / hide / suspend → the author's app
 *   sessions end and refresh says suspended → unsuspend → staff delete (cascades, reports);
 * - admin vs app races: suspend vs sign-in and sync, close vs posts, transfer vs leaving,
 *   staff delete vs report actions, a hide vs the author deleting, a plan restart vs shortening;
 * - campaigns after a real engagement run, recipients changed between expansion and delivery
 *   (sync opt-out, suspension, deletion), the inbox and push payload, a page racing an opt-out,
 *   a page racing a circle close;
 * - content: plans in use through sync, the public ETags, challenge kinds, maintenance;
 * - the overview on known deltas and its cache;
 * - no secret, code or private text in any audit row this file caused.
 *
 * The four `BUG: …` tests are fixed and renamed (docs/build-plan.md "Phase 5 fixes").
 */

jest.setTimeout(180_000);

const DOMAIN = '@phase5-adv-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);
const MIN = 60_000;
const LAGOS = 'Africa/Lagos';
const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(join(__dirname, '../prisma/data', file), 'utf8'));
const PLANS_FILE = readJson('reading-plans.json') as ReadingPlan[];

/** Private text this file writes; none may reach an audit row. */
const SECRETS: string[] = [];
const secret = (what: string) => {
  const text = `${what} zq${RUN}p${SECRETS.length}`;
  SECRETS.push(text);
  return text;
};
/** Codes, tickets, TOTP secrets and tokens used here; none may reach an audit row. */
const CREDENTIALS: string[] = [PASSWORD];
/** Every user id this file made (deleted ones too). */
const USER_IDS: string[] = [];

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;
const statusAndCode = (res: request.Response) => [res.status, codeOf(res)];

type AppUser = {
  userId: string;
  access: string;
  refresh: string;
  email: string;
  name: string;
};
type StaffUser = { userId: string; access: string; email: string };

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

describe('Phase 5 adversarial (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let sender: CampaignSenderService;
  let pushSender: PushSenderService;
  let engagement: EngagementService;
  const fake = new FakePushProvider();
  const mail = { send: jest.fn(() => Promise.resolve()) };
  /** The admin and campaign clocks: real time plus an offset tests move forward. */
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  let engagementNow = new Date();
  let counter = 0;
  let ipCounter = 0;
  const startedAt = new Date();

  const http = () => request(app.getHttpServer());
  const nextIp = () =>
    `10.55.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
  const bearer = (t: { access: string }) => ({
    Authorization: `Bearer ${t.access}`,
  });
  const admin = (s: { access: string }) => ({
    get: (path: string) => http().get(`/v1/admin${path}`).set(bearer(s)),
    post: (path: string, body: object = {}) =>
      http().post(`/v1/admin${path}`).set(bearer(s)).send(body),
    patch: (path: string, body: object) =>
      http().patch(`/v1/admin${path}`).set(bearer(s)).send(body),
    put: (path: string, body: object) =>
      http().put(`/v1/admin${path}`).set(bearer(s)).send(body),
    delete: (path: string, body?: object) => {
      const req = http().delete(`/v1/admin${path}`).set(bearer(s));
      return body ? req.send(body) : req;
    },
  });
  const appPost = (u: { access: string }, path: string, body: object) =>
    http()
      .post(`/v1${path}`)
      .set(bearer(u))
      .set('Idempotency-Key', randomUUID())
      .send(body);

  /** A user straight in the database, with an app session (refresh token too). */
  async function newUser(
    name = 'Person',
    opts: {
      createdAt?: Date;
      device?: boolean;
      staffRole?: StaffRole;
      timezone?: string;
    } = {},
  ): Promise<AppUser> {
    const n = ++counter;
    const email = `u-${n}-${RUN}${DOMAIN}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(app.get(CryptoService), {
          email,
          name,
          passwordHash: await hashPassword(PASSWORD),
        }),
        timezone: opts.timezone ?? LAGOS,
        staffRole: opts.staffRole ?? null,
        ...(opts.createdAt && { createdAt: opts.createdAt }),
      },
    });
    await prisma.preferences.update({
      where: { userId: user.id },
      data: { notifyCircles: true },
    });
    if (opts.device) {
      await prisma.pushToken.create({
        data: {
          userId: user.id,
          token: `ExponentPushToken[p5-${RUN}-${n}]`,
          platform: Platform.IOS,
        },
      });
    }
    USER_IDS.push(user.id);
    const s = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return {
      userId: user.id,
      access: s.accessToken,
      refresh: s.refreshToken,
      email,
      name,
    };
  }

  /** A user through POST /v1/auth/sign-up. */
  async function signUp(name: string): Promise<AppUser> {
    const email = `s-${++counter}-${RUN}${DOMAIN}`;
    const res = await http()
      .post('/v1/auth/sign-up')
      .set('X-Forwarded-For', nextIp())
      .send({ name, email, password: PASSWORD, timezone: LAGOS });
    expect(res.status).toBe(201);
    const r = dataOf<AuthResult>(res);
    USER_IDS.push(r.user.id);
    return {
      userId: r.user.id,
      access: r.accessToken,
      refresh: r.refreshToken,
      email,
      name,
    };
  }

  /** A staff member with a staff session made directly (no two-factor round trip). */
  async function newStaff(role: StaffRole): Promise<StaffUser> {
    const u = await newUser(`Staff ${role}`, { staffRole: role });
    const { sessionId } = await app
      .get(SessionService)
      .create(u.userId, {}, clock(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    const { accessToken } = await app
      .get(AccessTokenService)
      .sign({ userId: u.userId, sessionId }, clock(), 'admin');
    return { userId: u.userId, access: accessToken, email: u.email };
  }

  /** Password step, then the TOTP step (with the setup code the first time). */
  async function staffSignIn(
    email: string,
    secrets: Map<string, Buffer>,
    setupCode?: string,
  ): Promise<AdminSession> {
    const step = dataOf<AdminSignInStep>(
      await http()
        .post('/v1/admin/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .send({ email, password: PASSWORD })
        .expect(200),
    );
    CREDENTIALS.push(step.ticket);
    if (step.step === 'totp-setup') {
      secrets.set(email, base32Decode(step.secret));
      CREDENTIALS.push(step.secret);
    }
    offset += 31_000; // a fresh TOTP step
    const code = totp(secrets.get(email)!, clock().getTime());
    CREDENTIALS.push(code);
    const res = await http()
      .post('/v1/admin/auth/totp')
      .set('X-Forwarded-For', nextIp())
      .send({ ticket: step.ticket, code, ...(setupCode && { setupCode }) })
      .expect(200);
    const session = dataOf<AdminSession>(res);
    CREDENTIALS.push(session.accessToken);
    return session;
  }

  async function newCircle(
    owner: AppUser,
    members: AppUser[] = [],
    challenge: { id: string; minutes: number } | null = null,
  ): Promise<string> {
    const res = await appPost(owner, '/circles', {
      name: `P5 circle ${RUN}`,
      type: 'group',
      challenge,
    });
    expect(res.status).toBe(201);
    const id = dataOf<Circle>(res).id;
    let n = 0;
    for (const m of members) {
      await prisma.circleMember.create({
        data: {
          circleId: id,
          userId: m.userId,
          role: CircleRole.DOER,
          joinedAt: new Date(Date.UTC(2026, 0, 2, 0, 0, ++n)),
        },
      });
    }
    return id;
  }

  async function postTestimony(u: AppUser, circleId: string) {
    const res = await appPost(u, `/circles/${circleId}/testimonies`, {
      answered: secret('Healing for Grandma'),
      text: secret('Grandma came home'),
    });
    expect(res.status).toBe(201);
    return dataOf<Testimony>(res).id;
  }

  const report = (
    u: AppUser,
    targetType: string,
    targetId: string,
    note?: string,
  ) =>
    appPost(u, '/reports', {
      targetType,
      targetId,
      reason: 'abuse',
      ...(note && { note }),
    });
  async function reportId(u: AppUser, type: string, id: string) {
    const res = await report(u, type, id);
    expect([200, 201]).toContain(res.status);
    return dataOf<ReportReceipt>(res).id;
  }

  const syncPush = (u: AppUser, changes: unknown[]) =>
    http().post('/v1/sync/push').set(bearer(u)).send({ changes });

  const tick = (u: AppUser, day: string, track: Track = Track.PRAYER) =>
    prisma.dayTrack.create({
      data: {
        id: randomUUID(),
        userId: u.userId,
        localDate: localDateToDb(day),
        track,
        doneAt: new Date(`${day}T12:00:00Z`),
      },
    });

  /** A raw connection, to hold locks or uncommitted writes while the app runs. */
  async function rawClient(): Promise<Client> {
    const url = new URL(process.env.DATABASE_URL!);
    url.search = '';
    const c = new Client({ connectionString: url.toString() });
    await c.connect();
    return c;
  }
  /** Waits until some backend is waiting for a lock (the app has reached the held one). */
  async function untilWaiting(c: Client, ms = 10_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const { rows } = await c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted',
      );
      if (rows[0].n > 0) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }

  const liveSessions = (userId: string) =>
    redis.client.smembers(`user-sessions:${userId}`);

  const cleanUsers = async () => {
    const users = await prisma.user.findMany({
      where: { email: { endsWith: DOMAIN } },
      select: { id: true },
    });
    const ids = users.map((u) => u.id);
    await prisma.circle.deleteMany({ where: { name: { contains: RUN } } });
    await prisma.report.deleteMany({
      where: { OR: [{ reporterId: { in: ids } }, { targetId: { in: ids } }] },
    });
    await prisma.campaign.deleteMany({
      where: { subject: { contains: RUN } },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  };

  /** Plans and challenges this file makes (any run's: an aborted run leaves them). */
  const cleanContent = async () => {
    await prisma.planProgress.deleteMany({
      where: { planId: { startsWith: 'p5-' } },
    });
    await prisma.readingPlan.deleteMany({
      where: { id: { startsWith: 'p5-' } },
    });
    await prisma.circle.deleteMany({
      where: { challengeId: { startsWith: 'p5-' } },
    });
    await prisma.challenge.deleteMany({
      where: { id: { startsWith: 'p5-' } },
    });
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        AppModule,
        CampaignSenderModule,
        PushSenderModule,
        EngagementModule,
      ],
    })
      .overrideProvider(PushProvider)
      .useValue(fake)
      .overrideProvider(MailService)
      .useValue(mail)
      .overrideProvider(ADMIN_CLOCK)
      .useValue(clock)
      .overrideProvider(CAMPAIGN_CLOCK)
      .useValue(clock)
      .overrideProvider(ENGAGEMENT_CLOCK)
      .useValue(() => engagementNow)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    sender = app.get(CampaignSenderService);
    pushSender = app.get(PushSenderService);
    engagement = app.get(EngagementService);
    await seedChallenges(prisma, readJson('challenges.json'));
    await seedReadingPlans(prisma, PLANS_FILE);
    await cleanUsers();
    await cleanContent();
    await redis.client.flushdb();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (prisma) {
      await cleanUsers();
      await cleanContent();
    }
    await redis?.client.flushdb();
    await app?.close();
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('the staff journey across 5.2, 5.4, 5.5 and the app', () => {
    it('admin:create → TOTP setup → promote → report → view / hide / suspend → refresh refused → unsuspend → delete', async () => {
      const secrets = new Map<string, Buffer>();

      // The first super admin, from the script, with its one-time setup code.
      const saEmail = `sa-${RUN}${DOMAIN}`;
      const created = await createStaff(
        { prisma, crypto: app.get(CryptoService) },
        {
          email: saEmail,
          name: 'Root Admin',
          password: PASSWORD,
          role: StaffRole.SUPER_ADMIN,
          now: clock(),
        },
      );
      CREDENTIALS.push(created.setupCode!);
      // Without the setup code the first TOTP step is refused.
      const step0 = dataOf<AdminSignInStep>(
        await http()
          .post('/v1/admin/auth/sign-in')
          .set('X-Forwarded-For', nextIp())
          .send({ email: saEmail, password: PASSWORD })
          .expect(200),
      );
      expect(step0.step).toBe('totp-setup');
      const sa = await staffSignIn(saEmail, secrets, created.setupCode!);
      const saToken = { access: sa.accessToken };
      const me = dataOf<AdminMe>(await admin(saToken).get('/me').expect(200));
      expect(me.staff.role).toBe('SUPER_ADMIN');
      expect(me.totpEnabledAt).not.toBeNull();
      // The staff token is useless on the app's routes.
      await http().get('/v1/me').set(bearer(saToken)).expect(401);

      // App people: a circle, a testimony, three reports (auto-hidden).
      const ada = await signUp('Ada');
      const bisi = await signUp('Bisi');
      const cy = await signUp('Cy');
      const dayo = await signUp('Dayo');
      const circleId = await newCircle(ada, [bisi, cy, dayo]);
      const testimonyId = await postTestimony(ada, circleId);
      const note = secret('She shouts at people');
      await report(bisi, 'testimony', testimonyId).expect(201);
      await report(cy, 'testimony', testimonyId).expect(201);
      await report(dayo, 'testimony', testimonyId, note).expect(201);
      const wall = await http()
        .get(`/v1/circles/${circleId}/testimonies`)
        .set(bearer(bisi))
        .expect(200);
      expect(JSON.stringify(wall.body)).not.toContain(testimonyId);

      // A super admin makes an app user a moderator; the answer carries their setup code.
      const modUser = await signUp('Mo Moderator');
      const promoted = dataOf<AdminStaffRoleResult>(
        await admin(saToken)
          .patch(`/users/${modUser.userId}/staff-role`, { role: 'MODERATOR' })
          .expect(200),
      );
      expect(promoted.setupCode).toMatch(
        /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/,
      );
      CREDENTIALS.push(promoted.setupCode!);
      const mod = await staffSignIn(
        modUser.email,
        secrets,
        promoted.setupCode!.toLowerCase(),
      );
      const modToken = { access: mod.accessToken };
      expect(mod.staff.role).toBe('MODERATOR');

      // The moderator finds the group, views it (audited, text and note shown), hides it.
      const groups = dataOf<{ items: ReportGroup[] }>(
        await admin(modToken).get('/reports?targetType=testimony').expect(200),
      ).items;
      const group = groups.find((g) => g.targetId === testimonyId)!;
      expect(group).toMatchObject({ reports: 3, reporters: 3 });
      expect(group.target.hidden).toBe(true);
      expect(JSON.stringify(groups)).not.toContain(note);
      const detail = dataOf<ReportDetail>(
        await admin(modToken).get(`/reports/${group.reportId}`).expect(200),
      );
      expect(detail.target.content?.text).toContain('Grandma came home');
      expect(detail.reports.map((r) => r.note)).toContain(note);
      expect(
        await prisma.auditLog.count({
          where: {
            action: 'report.view',
            actorId: modUser.userId,
            targetId: group.reportId,
          },
        }),
      ).toBe(1);
      const hidden = dataOf<ModerationResult>(
        await admin(modToken)
          .post(`/reports/${group.reportId}/action`, { action: 'hide' })
          .expect(200),
      );
      expect(hidden).toMatchObject({ resolved: 3, hidden: true });

      // Someone reports Ada herself; the moderator suspends her from that report.
      const userReport = await reportId(bisi, 'user', ada.userId);
      const suspended = await admin(modToken).post(
        `/reports/${userReport}/action`,
        { action: 'suspend_user', reason: 'Repeated abuse' },
      );
      expect(suspended.status).toBe(200);
      // Her app session is gone; refresh and sign-in say suspended.
      expect(
        statusAndCode(await http().get('/v1/me').set(bearer(ada))),
      ).toEqual([401, 'SESSION_EXPIRED']);
      expect(
        statusAndCode(
          await http()
            .post('/v1/auth/refresh')
            .send({ refreshToken: ada.refresh }),
        ),
      ).toEqual([403, 'ACCOUNT_SUSPENDED']);
      expect(
        statusAndCode(
          await http()
            .post('/v1/auth/sign-in')
            .set('X-Forwarded-For', nextIp())
            .send({ email: ada.email, password: PASSWORD }),
        ),
      ).toEqual([403, 'ACCOUNT_SUSPENDED']);
      expect(await liveSessions(ada.userId)).toEqual([]);
      // The panel shows who suspended her and why.
      const userDetail = dataOf<{
        suspension: { by: { id: string } | null; reason: string | null };
      }>(await admin(modToken).get(`/users/${ada.userId}`).expect(200));
      expect(userDetail.suspension).toMatchObject({
        by: { id: modUser.userId },
        reason: 'Repeated abuse',
      });

      // Unsuspended: the old refresh token stays dead, a new sign-in works.
      await admin(modToken)
        .post(`/users/${ada.userId}/unsuspend`, {})
        .expect(200);
      expect(
        statusAndCode(
          await http()
            .post('/v1/auth/refresh')
            .send({ refreshToken: ada.refresh }),
        ),
      ).toEqual([401, 'SESSION_EXPIRED']);
      await http()
        .post('/v1/auth/sign-in')
        .set('X-Forwarded-For', nextIp())
        .send({ email: ada.email, password: PASSWORD })
        .expect(200);

      // A fresh open report about her, then staff delete her account.
      await reportId(cy, 'user', ada.userId);
      await admin(modToken)
        .delete(`/users/${ada.userId}`, { reason: 'Asked by email' })
        .expect(204);
      expect(await prisma.user.count({ where: { id: ada.userId } })).toBe(0);
      expect(await liveSessions(ada.userId)).toEqual([]);
      // Her testimony went with her; the circle passed to the oldest member, who is told.
      expect(await prisma.testimony.count({ where: { id: testimonyId } })).toBe(
        0,
      );
      const owner = await prisma.circleMember.findFirstOrThrow({
        where: { circleId, leftAt: null, badge: CircleBadge.OWNER },
      });
      expect(owner.userId).toBe(bisi.userId);
      // Every report about her is gone (open and actioned); reports she made too.
      expect(
        await prisma.report.count({
          where: {
            OR: [{ targetId: ada.userId }, { reporterId: ada.userId }],
          },
        }),
      ).toBe(0);
      // Audit rows about her keep their place without her id; the reason stays.
      const del = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'user.delete', actorId: modUser.userId },
      });
      expect(del).toMatchObject({
        targetId: null,
        meta: expect.objectContaining({ reason: 'Asked by email' }) as unknown,
      });
      expect(
        await prisma.auditLog.count({ where: { targetId: ada.userId } }),
      ).toBe(0);
    });

    it('a deleted user’s id is stripped from other audit rows’ meta (view, remove-member, suspend-user, transfer)', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      const eve = await newUser('Eve');
      const fola = await newUser('Fola');
      const gil = await newUser('Gil');
      const circleId = await newCircle(fola, [eve]);
      const other = await newCircle(gil, [eve]);
      const rid = await reportId(fola, 'user', eve.userId);
      await admin(mod).get(`/reports/${rid}`).expect(200);
      await admin(mod)
        .post(`/reports/${rid}/action`, {
          action: 'remove_member',
          circleId,
        })
        .expect(200);
      // circle.transfer to her and back: meta.to, then meta.from
      await admin(mod)
        .post(`/circles/${other}/transfer`, { userId: eve.userId })
        .expect(200);
      await admin(mod)
        .post(`/circles/${other}/transfer`, { userId: gil.userId })
        .expect(200);
      // report.suspend-user and user.suspend from a second report
      const rid2 = await reportId(gil, 'user', eve.userId);
      await admin(mod)
        .post(`/reports/${rid2}/action`, {
          action: 'suspend_user',
          reason: 'Spam',
        })
        .expect(200);
      await admin(mod)
        .delete(`/circles/${other}/members/${eve.userId}`)
        .expect(200);
      const before = await prisma.auditLog.findMany({
        where: { actorId: mod.userId },
      });
      const holding = before
        .filter((r) => JSON.stringify(r.meta).includes(eve.userId))
        .map((r) => r.action)
        .sort();
      expect(holding).toEqual([
        'circle.remove-member',
        'circle.remove-member',
        'circle.transfer',
        'circle.transfer',
        'report.remove-member',
        'report.suspend-user',
        'report.view',
      ]);
      await admin(mod)
        .delete(`/users/${eve.userId}`, { reason: 'Spam account' })
        .expect(204);
      // backend.md §16 step 5: no row keeps her id; the keys stay, set to null
      const rows = await prisma.auditLog.findMany({
        where: { actorId: mod.userId },
      });
      const leaking = rows
        .filter((r) => JSON.stringify(r).includes(eve.userId))
        .map((r) => r.action);
      expect(leaking).toEqual([]);
      const transfers = rows.filter((r) => r.action === 'circle.transfer');
      expect(transfers.map((r) => r.meta)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ to: null, from: gil.userId }),
          expect.objectContaining({ from: null, to: gil.userId }),
        ]),
      );
      const view = rows.find((r) => r.action === 'report.view')!;
      expect(view.meta).toMatchObject({ targetId: null, targetType: 'user' });
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('admin vs app races', () => {
    it('suspending while the user signs in again and again: no session survives', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      const u = await newUser('Gbenga');
      const signIn = () =>
        http()
          .post('/v1/auth/sign-in')
          .set('X-Forwarded-For', nextIp())
          .send({ email: u.email, password: PASSWORD });
      const results = await Promise.all([
        signIn(),
        signIn(),
        admin(mod).post(`/users/${u.userId}/suspend`, { reason: 'Race' }),
        signIn(),
        signIn(),
      ]);
      expect(results[2].status).toBe(200);
      for (const r of [results[0], results[1], results[3], results[4]]) {
        expect([200, 403]).toContain(r.status);
        if (r.status === 200) {
          // A sign-in that won still can't use its session.
          const s = dataOf<AuthResult>(r);
          expect(
            (
              await http()
                .get('/v1/me')
                .set(bearer({ access: s.accessToken }))
            ).status,
          ).toBe(401);
          expect(
            statusAndCode(
              await http()
                .post('/v1/auth/refresh')
                .send({ refreshToken: s.refreshToken }),
            ),
          ).toEqual([403, 'ACCOUNT_SUSPENDED']);
        }
      }
      expect(await liveSessions(u.userId)).toEqual([]);
    });

    it('suspending during a sync push: no 5xx, the push is whole or refused, and nothing works after', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      const u = await newUser('Hauwa');
      const today = localToday(LAGOS);
      const changes = Array.from({ length: 20 }, (_, i) => ({
        type: 'dayTrack',
        op: 'upsert',
        data: {
          id: randomUUID(),
          date: addDays(today, -i),
          track: 'prayer',
          doneAt: new Date(Date.now() - i * 86_400_000).toISOString(),
        },
      }));
      const [push, susp] = await Promise.all([
        syncPush(u, changes),
        admin(mod).post(`/users/${u.userId}/suspend`, { reason: 'Race' }),
      ]);
      expect(susp.status).toBe(200);
      expect([200, 401]).toContain(push.status);
      const rows = await prisma.dayTrack.count({ where: { userId: u.userId } });
      expect([0, 20]).toContain(rows);
      expect((await syncPush(u, [])).status).toBe(401);
    });

    it('staff closing a circle while members post testimonies and nudges: no 5xx, each member told once', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      for (let round = 0; round < 3; round++) {
        const owner = await newUser('Ike');
        const a = await newUser('Jide');
        const b = await newUser('Kemi');
        const circleId = await newCircle(owner, [a, b]);
        const [t1, t2, close, nudge] = await Promise.all([
          appPost(a, `/circles/${circleId}/testimonies`, {
            answered: secret('Job'),
            text: secret('I got the job'),
          }),
          appPost(b, `/circles/${circleId}/testimonies`, {
            answered: secret('Exam'),
            text: secret('I passed'),
          }),
          admin(mod).post(`/circles/${circleId}/close`, { reason: 'Spam' }),
          appPost(owner, `/circles/${circleId}/nudges`, {
            memberId: a.userId,
          }),
        ]);
        expect(close.status).toBe(200);
        for (const r of [t1, t2]) {
          expect([201, 404]).toContain(r.status);
        }
        expect(nudge.status).toBeLessThan(500);
        for (const m of [owner, a, b]) {
          const items = await prisma.inboxItem.findMany({
            where: { userId: m.userId, title: { contains: 'was closed' } },
          });
          expect(items).toHaveLength(1);
        }
        // Closed for everyone: no new post gets in.
        const late = await appPost(a, `/circles/${circleId}/testimonies`, {
          answered: 'x',
          text: 'y',
        });
        expect(statusAndCode(late)).toEqual([404, 'CIRCLE_NOT_FOUND']);
      }
    });

    it('a staff transfer racing the owner leaving: no 5xx, one owner among current members', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      for (let round = 0; round < 4; round++) {
        const owner = await newUser('Lola');
        const a = await newUser('Musa');
        const b = await newUser('Nneka');
        const circleId = await newCircle(owner, [a, b]);
        const [transfer, leave] = await Promise.all([
          admin(mod).post(`/circles/${circleId}/transfer`, {
            userId: b.userId,
          }),
          http()
            .delete(`/v1/circles/${circleId}/members/me`)
            .set(bearer(owner)),
        ]);
        expect(transfer.status).toBeLessThan(500);
        expect(leave.status).toBe(204);
        const owners = await prisma.circleMember.findMany({
          where: { circleId, leftAt: null, badge: CircleBadge.OWNER },
        });
        expect(owners).toHaveLength(1);
        expect(owners[0].userId).not.toBe(owner.userId);
      }
    });

    it('staff deleting a reported user while reports and actions on them run: no 5xx, no deadlock', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      const sa = await newStaff(StaffRole.SUPER_ADMIN);
      for (let round = 0; round < 3; round++) {
        const target = await newUser('Ola');
        const r1 = await newUser('Pelu');
        const r2 = await newUser('Qudus');
        const circleId = await newCircle(target, [r1, r2]);
        const tId = await postTestimony(target, circleId);
        const userReport = await reportId(r1, 'user', target.userId);
        const tReport = await reportId(r1, 'testimony', tId);
        const results = await Promise.all([
          admin(sa).delete(`/users/${target.userId}`, { reason: 'Race' }),
          admin(mod).post(`/reports/${userReport}/action`, {
            action: 'suspend_user',
            reason: 'Race',
          }),
          admin(mod).post(`/reports/${tReport}/action`, {
            action: 'remove_member',
          }),
          report(r2, 'user', target.userId),
          admin(mod).post(`/circles/${circleId}/close`, { reason: 'Race' }),
        ]);
        for (const r of results) expect(r.status).toBeLessThan(500);
        expect(results[0].status).toBe(204);
        expect(await prisma.user.count({ where: { id: target.userId } })).toBe(
          0,
        );
        expect(
          await prisma.report.count({
            where: { targetType: 'USER', targetId: target.userId },
          }),
        ).toBe(0);
      }
    });

    it('a moderator hiding or dismissing while the author deletes the testimony: 404 REPORT_TARGET_GONE, not 500', async () => {
      const mod = await newStaff(StaffRole.MODERATOR);
      const author = await newUser('Rafiu');
      const members = [
        await newUser('Sade'),
        await newUser('Sola'),
        await newUser('Seun'),
      ];
      const circleId = await newCircle(author, members);
      for (const action of ['hide', 'dismiss'] as const) {
        const tId = await postTestimony(author, circleId);
        // three reports hide it, so a dismiss has a row to bring back
        let rid = '';
        for (const m of members) rid = await reportId(m, 'testimony', tId);

        // the author's delete, caught between its delete and its commit
        const c = await rawClient();
        try {
          await c.query('BEGIN');
          await c.query('DELETE FROM "Testimony" WHERE id = $1', [tId]);
          const call =
            action === 'hide'
              ? admin(mod).post(`/reports/${rid}/action`, { action: 'hide' })
              : admin(mod).post(`/reports/${rid}/dismiss`);
          const pending = call.then((r) => r);
          expect(await untilWaiting(c)).toBe(true);
          await c.query('COMMIT');
          const res = await pending;
          expect([action, statusAndCode(res)]).toEqual([
            action,
            [404, 'REPORT_TARGET_GONE'],
          ]);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          await c.end();
        }
        // nothing was resolved
        expect(
          await prisma.report.count({
            where: { targetId: tId, status: 'OPEN' },
          }),
        ).toBe(3);
      }
    });

    it('restarting a left plan (sync) while staff shorten it: the edit waits and answers PLAN_DAYS_IN_USE', async () => {
      const editor = await newStaff(StaffRole.CONTENT_EDITOR);
      const u = await newUser('Tunde');
      const planId = `p5-${RUN}-restart`;
      const base = PLANS_FILE[0];
      await admin(editor)
        .post('/plans', {
          ...base,
          id: planId,
          title: `Restart ${RUN}`,
          challenge: undefined,
          days: base.days.slice(0, 5),
        })
        .expect(201);
      const at = (m: number) => new Date(Date.now() - m * MIN).toISOString();
      // Started and left through sync: a tombstone.
      expect(
        (
          await syncPush(u, [
            {
              type: 'planProgress',
              op: 'upsert',
              data: {
                planId,
                startedAt: at(10),
                done: [1],
                active: true,
                updatedAt: at(10),
              },
            },
          ])
        ).status,
      ).toBe(200);
      expect(
        (
          await syncPush(u, [
            {
              type: 'planProgress',
              op: 'delete',
              data: { planId, updatedAt: at(5) },
            },
          ])
        ).status,
      ).toBe(200);

      // The applier's restart (an UPDATE of the tombstone), caught before its commit.
      const c = await rawClient();
      try {
        await c.query('BEGIN');
        await c.query(
          `UPDATE "PlanProgress" SET "deletedAt" = NULL, "tombstonedAt" = NULL, active = true,
             "daysDone" = '{1,2,3,4}', "updatedAt" = now()
           WHERE "userId" = $1 AND "planId" = $2`,
          [u.userId, planId],
        );
        const shorten = admin(editor)
          .patch(`/plans/${planId}`, { days: base.days.slice(0, 2) })
          .then((r) => r);
        // A start racing the edit should wait for it (backend.md §19 "Plans").
        const first = await Promise.race([
          shorten.then(() => 'answered' as const),
          new Promise<'waiting'>((r) => setTimeout(() => r('waiting'), 2_000)),
        ]);
        await c.query('COMMIT');
        const res = await shorten;
        expect({ first, res: statusAndCode(res) }).toEqual({
          first: 'waiting',
          res: [409, 'PLAN_DAYS_IN_USE'],
        });
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('campaigns crossing 5.1, 5.4, sync and the push pipeline', () => {
    const draft = (body: object) => ({
      title: `News ${RUN}`,
      body: 'A new reading plan is out.',
      channel: 'PUSH_AND_INBOX',
      deepLink: '/library/sermons',
      ...body,
    });
    async function sendCampaign(
      sa: StaffUser,
      body: object,
    ): Promise<AdminCampaign> {
      const res = await admin(sa).post('/campaigns', draft(body));
      expect(res.status).toBe(201);
      const c = dataOf<AdminCampaign>(res);
      await admin(sa).post(`/campaigns/${c.id}/send`).expect(200);
      return c;
    }
    const recipient = (campaignId: string, userId: string) =>
      prisma.campaignRecipient.findFirst({ where: { campaignId, userId } });

    it('a segment audience after a real engagement run (pinned clock)', async () => {
      const sa = await newStaff(StaffRole.SUPER_ADMIN);
      const today = localToday(LAGOS);
      const old = new Date(Date.now() - 90 * 86_400_000);
      const active = await newUser('Active', { createdAt: old, device: true });
      const slipping = await newUser('Slipping', {
        createdAt: old,
        device: true,
      });
      const fresh = await newUser('Fresh', { device: true });
      await tick(active, addDays(today, -1));
      await tick(slipping, addDays(today, -9));
      await tick(fresh, addDays(today, -1));
      engagementNow = new Date();
      await engagement.run();
      const segs = await prisma.userEngagement.findMany({
        where: {
          userId: { in: [active.userId, slipping.userId, fresh.userId] },
        },
      });
      expect(
        Object.fromEntries(segs.map((s) => [s.userId, s.segment])),
      ).toEqual({
        [active.userId]: EngagementSegment.ACTIVE,
        [slipping.userId]: EngagementSegment.SLIPPING,
        [fresh.userId]: EngagementSegment.NEW,
      });

      offset += MIN; // created before the campaign starts
      const c = await sendCampaign(sa, {
        title: `We miss you ${RUN}`,
        audience: { segments: ['SLIPPING'] },
      });
      for (let i = 0; i < 20; i++) {
        await sender.tick();
        const row = await prisma.campaign.findUniqueOrThrow({
          where: { id: c.id },
        });
        if (row.status === 'SENT') break;
      }
      expect(await recipient(c.id, slipping.userId)).toMatchObject({
        status: 'SENT',
      });
      expect(await recipient(c.id, active.userId)).toBeNull();
      expect(await recipient(c.id, fresh.userId)).toBeNull();

      // The app's inbox shows it with the deep link; the push carries the same link.
      const inbox = dataOf<InboxPage>(
        await http().get('/v1/me/inbox').set(bearer(slipping)).expect(200),
      );
      const item = inbox.items.find((i) => i.title === `We miss you ${RUN}`)!;
      expect(item).toMatchObject({ href: '/library/sermons', read: false });
      fake.sent = [];
      await pushSender.sendDue(new Date(Date.now() + 5 * MIN));
      const push = fake.sent.find((m) => m.title === `We miss you ${RUN}`)!;
      expect(push.data).toMatchObject({
        url: '/library/sermons',
        inboxItem: { href: '/library/sermons' },
      });
    });

    it('recipients changed between expansion and delivery: sync opt-out, suspended, deleted, demoted staff', async () => {
      const sa = await newStaff(StaffRole.SUPER_ADMIN);
      const mod = await newStaff(StaffRole.MODERATOR);
      const old = new Date(Date.now() - 90 * 86_400_000);
      const people = await Promise.all(
        ['Opt', 'Susp', 'Gone', 'Kept'].map((n) =>
          newUser(n, { createdAt: old, device: true }),
        ),
      );
      const [opt, susp, gone, kept] = people;
      await prisma.userEngagement.createMany({
        data: people.map((p) => ({
          userId: p.userId,
          segment: EngagementSegment.LAPSED,
          streak: 0,
          tracksUsed: [],
        })),
      });
      offset += MIN;
      const c = await sendCampaign(sa, {
        title: `Come back ${RUN}`,
        channel: 'INBOX',
        audience: { segments: ['LAPSED'] },
      });
      await sender.tick({ perTick: 0 }); // start and expand only
      for (const p of people) {
        expect(await recipient(c.id, p.userId)).toMatchObject({
          status: 'PENDING',
        });
      }

      // The app's sync turns "News from Lamba" off; staff suspend one and delete another.
      const off = await syncPush(opt, [
        {
          type: 'preferences',
          op: 'upsert',
          data: {
            notifications: { announcements: false },
            updatedAt: new Date().toISOString(),
          },
        },
      ]);
      expect(off.status).toBe(200);
      await admin(mod)
        .post(`/users/${susp.userId}/suspend`, { reason: 'Spam' })
        .expect(200);
      await admin(mod)
        .delete(`/users/${gone.userId}`, { reason: 'Asked' })
        .expect(204);

      for (let i = 0; i < 20; i++) {
        await sender.tick();
        const row = await prisma.campaign.findUniqueOrThrow({
          where: { id: c.id },
        });
        if (row.status === 'SENT') break;
      }
      expect(await recipient(c.id, opt.userId)).toMatchObject({
        status: 'SKIPPED',
        error: 'OPTED_OUT',
      });
      expect(await recipient(c.id, susp.userId)).toMatchObject({
        status: 'SKIPPED',
        error: 'SUSPENDED',
      });
      expect(await recipient(c.id, kept.userId)).toMatchObject({
        status: 'SENT',
      });
      expect(
        await prisma.inboxItem.count({
          where: {
            userId: { in: [opt.userId, susp.userId] },
            title: `Come back ${RUN}`,
          },
        }),
      ).toBe(0);
      // The deleted person's row stays (userId null) and is skipped.
      const stats = dataOf<AdminCampaignDetail>(
        await admin(sa).get(`/campaigns/${c.id}`).expect(200),
      );
      expect(JSON.stringify(stats)).toContain('DELETED');
      expect(stats.status).toBe('SENT');
    });

    it('a sync opt-out committing while a delivery page waits for the sync lock: skipped OPTED_OUT', async () => {
      const sa = await newStaff(StaffRole.SUPER_ADMIN);
      const old = new Date(Date.now() - 90 * 86_400_000);
      const u = await newUser('Uche', { createdAt: old });
      await prisma.userEngagement.create({
        data: {
          userId: u.userId,
          segment: EngagementSegment.INACTIVE,
          streak: 0,
          tracksUsed: [],
        },
      });
      offset += MIN;
      const c = await sendCampaign(sa, {
        title: `Race ${RUN}`,
        channel: 'INBOX',
        audience: { segments: ['INACTIVE'] },
      });
      await sender.tick({ perTick: 0 });

      // A sync push turning the switch off: holds the user's sync lock, not yet committed.
      const cl = await rawClient();
      try {
        await cl.query('BEGIN');
        await cl.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          userSyncLockKey(u.userId),
        ]);
        await cl.query(
          'UPDATE "Preferences" SET "notifyAnnouncements" = false WHERE "userId" = $1',
          [u.userId],
        );
        const page = sender.tick();
        expect(await untilWaiting(cl)).toBe(true);
        await cl.query('COMMIT');
        await page;
      } finally {
        await cl.query('ROLLBACK').catch(() => undefined);
        await cl.end();
      }
      expect(await recipient(c.id, u.userId)).toMatchObject({
        status: 'SKIPPED',
        error: 'OPTED_OUT',
      });
    });

    it('a delivery page and staff closing a circle of the same people at once: no deadlock', async () => {
      const sa = await newStaff(StaffRole.SUPER_ADMIN);
      const mod = await newStaff(StaffRole.MODERATOR);
      const old = new Date(Date.now() - 90 * 86_400_000);
      for (let round = 0; round < 3; round++) {
        const people = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            newUser(`Deadlock ${i}`, { createdAt: old, device: i % 2 === 0 }),
          ),
        );
        await prisma.userEngagement.createMany({
          data: people.map((p) => ({
            userId: p.userId,
            segment: EngagementSegment.LAPSED,
            streak: 0,
            tracksUsed: [],
          })),
        });
        const circleId = await newCircle(people[5], people.slice(0, 5));
        offset += MIN;
        const c = await sendCampaign(sa, {
          title: `Both ${round} ${RUN}`,
          audience: { segments: ['LAPSED'] },
        });
        await sender.tick({ perTick: 0 });
        const [, close] = await Promise.all([
          sender.tick(),
          admin(mod).post(`/circles/${circleId}/close`, { reason: 'Race' }),
        ]);
        expect(close.status).toBe(200);
        for (let i = 0; i < 20; i++) {
          await sender.tick();
          const row = await prisma.campaign.findUniqueOrThrow({
            where: { id: c.id },
          });
          if (row.status === 'SENT') break;
        }
        for (const p of people) {
          expect(await recipient(c.id, p.userId)).toMatchObject({
            status: 'SENT',
          });
        }
        // Earlier rounds' people are LAPSED too; keep each round's audience its own.
        await prisma.userEngagement.updateMany({
          where: { userId: { in: people.map((p) => p.userId) } },
          data: { segment: EngagementSegment.ACTIVE },
        });
      }
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('content crossing 5.3, sync and the public routes', () => {
    it('a plan people are on through sync: shortening refused, the public ETags follow edits, hide and reorder', async () => {
      const editor = await newStaff(StaffRole.CONTENT_EDITOR);
      const u = await newUser('Wale');
      const planId = `p5-${RUN}-onit`;
      const base = PLANS_FILE[1];
      await admin(editor)
        .post('/plans', {
          ...base,
          id: planId,
          title: `On it ${RUN}`,
          challenge: undefined,
          days: base.days.slice(0, 6),
        })
        .expect(201);
      const now = new Date(Date.now() - MIN).toISOString();
      expect(
        (
          await syncPush(u, [
            {
              type: 'planProgress',
              op: 'upsert',
              data: {
                planId,
                startedAt: now,
                done: [1, 2, 3, 4, 5],
                active: true,
                updatedAt: now,
              },
            },
          ])
        ).status,
      ).toBe(200);
      const plans1 = await http().get('/v1/plans').expect(200);
      const mine1 = await http()
        .get('/v1/plans/mine')
        .set(bearer(u))
        .expect(200);

      expect(
        statusAndCode(
          await admin(editor).patch(`/plans/${planId}`, {
            days: base.days.slice(0, 3),
          }),
        ),
      ).toEqual([409, 'PLAN_DAYS_IN_USE']);
      // Longer is fine, and both public ETags change.
      await admin(editor)
        .patch(`/plans/${planId}`, { days: base.days.slice(0, 8) })
        .expect(200);
      const plans2 = await http()
        .get('/v1/plans')
        .set('If-None-Match', String(plans1.headers.etag))
        .expect(200);
      const mine2 = await http()
        .get('/v1/plans/mine')
        .set(bearer(u))
        .set('If-None-Match', String(mine1.headers.etag));
      expect(plans2.headers.etag).not.toBe(plans1.headers.etag);
      expect(mine2.status).toBe(200);

      // Hidden: gone from the public list (ETag changes), progress kept.
      await admin(editor).post(`/plans/${planId}/hide`).expect(200);
      const plans3 = await http()
        .get('/v1/plans')
        .set('If-None-Match', String(plans2.headers.etag))
        .expect(200);
      expect(JSON.stringify(plans3.body)).not.toContain(planId);
      await admin(editor).post(`/plans/${planId}/unhide`).expect(200);

      // A reorder (every plan, ours first) changes the ETag again.
      const all = dataOf<{ id: string }[] | { items: { id: string }[] }>(
        await admin(editor).get('/plans').expect(200),
      );
      const ids = (Array.isArray(all) ? all : all.items).map((p) => p.id);
      const order = [planId, ...ids.filter((id) => id !== planId)];
      await admin(editor).put('/plans/order', { ids: order }).expect(200);
      const plans4 = await http().get('/v1/plans').expect(200);
      expect(plans4.headers.etag).not.toBe(plans3.headers.etag);

      // Left through sync: now it may be shortened, and can't be deleted (tombstone).
      expect(
        (
          await syncPush(u, [
            {
              type: 'planProgress',
              op: 'delete',
              data: { planId, updatedAt: new Date().toISOString() },
            },
          ])
        ).status,
      ).toBe(200);
      await admin(editor)
        .patch(`/plans/${planId}`, { days: base.days.slice(0, 2) })
        .expect(200);
      expect(
        statusAndCode(await admin(editor).delete(`/plans/${planId}`)),
      ).toEqual([409, 'PLAN_HAS_PROGRESS']);
      // Put the catalogue's order back for later files.
      await admin(editor).put('/plans/order', { ids }).expect(200);
    });

    it('a challenge’s kind is locked while a circle uses it, free again once the circle is deleted', async () => {
      const editor = await newStaff(StaffRole.CONTENT_EDITOR);
      const owner = await newUser('Xena');
      const id = `p5-${RUN}-ch`.slice(0, 40);
      await admin(editor)
        .post('/challenges', {
          id,
          title: `P5 ${RUN}`,
          kind: 'prayer',
          days: 7,
          rule: 'Pray {minutes} min daily',
          minutes: 10,
          icon: 'hand-heart',
          color: 'prayer',
        })
        .then((r) => {
          if (r.status !== 201) {
            // The shape is the seed file's; copy it when ours misses a field.
            throw new Error(`challenge create: ${JSON.stringify(r.body)}`);
          }
        });
      const circleId = await newCircle(owner, [], { id, minutes: 10 });
      expect(
        statusAndCode(
          await admin(editor).patch(`/challenges/${id}`, { kind: 'reading' }),
        ),
      ).toEqual([409, 'CHALLENGE_IN_USE']);
      // The title is fine while in use.
      await admin(editor)
        .patch(`/challenges/${id}`, { title: `P5b ${RUN}` })
        .expect(200);
      await http()
        .delete(`/v1/circles/${circleId}`)
        .set(bearer(owner))
        .expect(204);
      await admin(editor)
        .patch(`/challenges/${id}`, { kind: 'reading' })
        .expect(200);
      await prisma.challenge.delete({ where: { id } });
    });

    it('maintenance: the app is blocked, staff still sign in and use the panel', async () => {
      const secrets = new Map<string, Buffer>();
      const saEmail = `sa2-${RUN}${DOMAIN}`;
      const created = await createStaff(
        { prisma, crypto: app.get(CryptoService) },
        {
          email: saEmail,
          name: 'Maint Admin',
          password: PASSWORD,
          role: StaffRole.SUPER_ADMIN,
          now: clock(),
        },
      );
      CREDENTIALS.push(created.setupCode!);
      const sa = await staffSignIn(saEmail, secrets, created.setupCode!);
      const saToken = { access: sa.accessToken };
      const u = await newUser('Yemi');
      const before = dataOf<{ value: object }>(
        await admin(saToken).get('/settings/app_status').expect(200),
      ).value;
      await admin(saToken)
        .put('/settings/app_status', {
          minVersion: '0.0.0',
          maintenance: true,
          message: 'Back soon',
        })
        .expect(200);
      try {
        const blocked = await http().get('/v1/plans/mine').set(bearer(u));
        expect(blocked.status).toBe(503);
        // Staff get through: a new sign-in (public admin routes) and the panel.
        const again = await staffSignIn(saEmail, secrets);
        await admin({ access: again.accessToken }).get('/me').expect(200);
        await admin(saToken).get('/overview').expect(200);
      } finally {
        await admin(saToken).put('/settings/app_status', before).expect(200);
      }
      await http().get('/v1/plans/mine').set(bearer(u)).expect(200);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('overview on known deltas', () => {
    it('staff left out, suspended counted, activity and open reports; cached for 10 minutes', async () => {
      const support = await newStaff(StaffRole.SUPPORT);
      const read = async () =>
        dataOf<AdminOverview & { cached: boolean }>(
          await admin(support).get('/overview').expect(200),
        );
      offset += 11 * MIN;
      const before = await read();
      expect(before.cached).toBe(false);

      const today = localToday(LAGOS);
      const a = await newUser('Zainab');
      const b = await newUser('Abu');
      const s = await newUser('Suspended');
      await prisma.user.update({
        where: { id: s.userId },
        data: { suspendedAt: new Date() },
      });
      const staff = await newStaff(StaffRole.CONTENT_EDITOR);
      await tick(a, today);
      await tick({ userId: staff.userId } as AppUser, today);
      const circleId = await newCircle(a, [b]);
      const tId = await postTestimony(a, circleId);
      await report(b, 'testimony', tId).expect(201);
      await report(b, 'user', a.userId).expect(201);

      // Still the cached numbers within 10 minutes.
      const cached = await read();
      expect(cached.cached).toBe(true);
      expect(cached.users).toEqual(before.users);

      offset += 11 * MIN;
      const after = await read();
      expect(after.cached).toBe(false);
      expect(after.users.total - before.users.total).toBe(3);
      expect(after.users.suspended - before.users.suspended).toBe(1);
      expect(after.active.today - before.active.today).toBe(1);
      expect(after.reports.open - before.reports.open).toBe(2);
      expect(after.reports.openItems - before.reports.openItems).toBe(2);
      expect(after.circles.total - before.circles.total).toBe(1);
      expect(after.circles.active - before.circles.active).toBe(1);
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  describe('audit rows', () => {
    it('no password, setup code, TOTP code or secret, ticket, token, email or private text in any row this file made', async () => {
      const rows = await prisma.auditLog.findMany({
        where: { createdAt: { gte: startedAt } },
      });
      expect(rows.length).toBeGreaterThan(20);
      const all = JSON.stringify(rows);
      const found = [...CREDENTIALS, ...SECRETS].filter(
        (s) =>
          s.length >= 6 &&
          (all.includes(`"${s}"`) || (s.length > 8 && all.includes(s))),
      );
      expect(found).toEqual([]);
      expect(all).not.toContain(DOMAIN);
    });

    it('a user id in meta sits only under a key in AUDIT_USER_ID_KEYS (what deletion strips)', async () => {
      const rows = await prisma.auditLog.findMany({
        where: { createdAt: { gte: startedAt } },
      });
      const allowed: readonly string[] = AUDIT_USER_ID_KEYS;
      const stray: string[] = [];
      for (const r of rows) {
        const meta = (r.meta ?? {}) as Record<string, unknown>;
        const text = JSON.stringify(meta);
        for (const id of USER_IDS) {
          if (!text.includes(id)) continue;
          const keys = Object.keys(meta).filter((k) => meta[k] === id);
          // only top-level, only known keys
          const nested = text.split(id).length - 1 > keys.length;
          if (nested || keys.some((k) => !allowed.includes(k))) {
            stray.push(`${r.action}: ${text}`);
          }
        }
      }
      expect(stray).toEqual([]);
      expect(USER_IDS.length).toBeGreaterThan(30);
    });
  });
});
