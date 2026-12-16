import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AxiosInstance } from 'axios';
import type { Job, Queue } from 'bullmq';
import { exportPKCS8, generateKeyPair } from 'jose';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { AuthProvider } from '../src/generated/prisma/client';
import { MailWorkerModule } from '../src/mail/mail.processor';
import { MAIL_QUEUE } from '../src/mail/mail.queue';
import { LogTransport, MAIL_TRANSPORT } from '../src/mail/mail.transport';
import {
  APPLE_REFRESH_TOKEN_CONTEXT,
  APPLE_REVOKE_URL,
  AppleAuthService,
  AppleTokenError,
  type AppleAuthConfig,
  type AppleProfile,
} from '../src/modules/auth/apple-auth.service';
import { REDIS_KEYS } from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import {
  GoogleAuthService,
  GoogleTokenError,
  type GoogleProfile,
} from '../src/modules/auth/google-auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { AppleRevokeProcessor } from '../src/modules/users/apple-revoke.processor';
import {
  APPLE_REVOKE_QUEUE,
  type AppleRevokeJobData,
} from '../src/modules/users/apple-revoke.queue';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS_KEY_PREFIX, RedisService } from '../src/redis/redis.service';
import type { AuthResult } from '../src/types/auth.types';

/**
 * Block 2.7: DELETE /me. Real database, Redis, mail queue (log transport)
 * and AppleAuthService with a fake HTTP client (no calls to Apple); Google
 * and Apple identity tokens are fakes: the JSON of the profile they vouch for.
 *
 * "Every table" is found from Postgres itself: every foreign key that points
 * at "User". The test seeds a row for each one and fails if a new table with
 * a user relation is added without a row here, so it can't go unchecked.
 */

jest.setTimeout(60_000);

const DOMAIN = '@delete-e2e.test';
const RUN = `e2e-del-${Date.now()}`;
const PASSWORD = 'quiet morning bread 7';
const DELETED_SUBJECT = 'Your Lamba account has been deleted';
const BUNDLE_ID = 'com.treasure.lamba';

type ErrorBody = { error: { code: string; message: string } };
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorOf = (res: request.Response) => (res.body as ErrorBody).error;

let ipCounter = 0;
const nextIp = () =>
  `10.27.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

class FakeGoogle {
  isConfigured(): boolean {
    return true;
  }
  verifyIdToken(idToken: string): Promise<GoogleProfile> {
    try {
      return Promise.resolve({
        // Issued just now unless the test says otherwise.
        issuedAt: Math.floor(Date.now() / 1000),
        ...(JSON.parse(idToken) as GoogleProfile),
      });
    } catch {
      return Promise.reject(new GoogleTokenError('bad token'));
    }
  }
}

/** The real service (client secret, revoke request), with fake identity tokens. */
class TestApple extends AppleAuthService {
  verifyIdentityToken(identityToken: string): Promise<AppleProfile> {
    try {
      return Promise.resolve({
        // Issued just now unless the test says otherwise.
        issuedAt: Math.floor(Date.now() / 1000),
        ...(JSON.parse(identityToken) as AppleProfile),
      });
    } catch {
      return Promise.reject(new AppleTokenError('bad token'));
    }
  }
}

/** A foreign key column pointing at "User". */
interface UserFk {
  table: string;
  column: string;
}

describe('Account: DELETE /me (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let crypto: CryptoService;
  let transport: LogTransport;
  let mailQueue: Queue;
  let revokeQueue: Queue<AppleRevokeJobData>;
  let appleConfig: AppleAuthConfig;
  let userFks: UserFk[];
  const applePost = jest.fn();
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const newEmail = (tag = 'user') =>
    `${tag}-${Date.now()}-${++counter}${DOMAIN}`;
  const bearer = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);
  const deleteMe = (token: string, body: object) =>
    bearer(http().delete('/v1/me'), token).send(body);
  const getMe = (token: string) => bearer(http().get('/v1/me'), token);
  const authPost = (path: string, body: object) =>
    http().post(`/v1/auth/${path}`).set('X-Forwarded-For', nextIp()).send(body);
  const expectError = (res: request.Response, status: number, code: string) =>
    expect({ status: res.status, code: errorOf(res)?.code }).toEqual({
      status,
      code,
    });

  async function passwordUser(): Promise<{ email: string; auth: AuthResult }> {
    const email = newEmail('pw');
    const res = await authPost('sign-up', {
      name: 'Treasure Odetokun',
      email,
      password: PASSWORD,
    }).expect(201);
    return { email, auth: dataOf<AuthResult>(res) };
  }

  /** A Google / Apple-only account (no password) with a session. */
  async function socialUser(
    provider: AuthProvider,
    appleRefreshToken?: string,
  ): Promise<{ email: string; sub: string; auth: AuthResult }> {
    const email = newEmail(provider.toLowerCase());
    const sub = `${RUN}-${provider}-${++counter}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(crypto, {
          email,
          name: 'Ada Social',
          passwordHash: null,
          emailVerifiedAt: new Date(),
        }),
        identities: { create: { provider, providerUserId: sub, email } },
      },
    });
    if (appleRefreshToken) {
      await prisma.authIdentity.updateMany({
        where: { userId: user.id },
        data: {
          appleRefreshTokenEnc: await crypto.encryptFor(
            user.id,
            appleRefreshToken,
            APPLE_REFRESH_TOKEN_CONTEXT,
          ),
        },
      });
    }
    return {
      email,
      sub,
      auth: await app.get(AuthService).startSession(user, {}),
    };
  }

  async function countFor(fk: UserFk, userId: string): Promise<number> {
    const rows = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${fk.table}" WHERE "${fk.column}" = $1`,
      userId,
    );
    return rows[0].n;
  }

  async function countsFor(userId: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const fk of userFks) {
      out[`${fk.table}.${fk.column}`] = await countFor(fk, userId);
    }
    return out;
  }

  /** Rows the shared parents need (one set per run). */
  const shared = {
    sermonId: `${RUN}-sermon`,
    planId: `${RUN}-plan`,
    challengeId: `${RUN}-challenge`,
    verseId: `${RUN}-verse`,
    orgId: '',
    campusId: '',
    orgChallengeId: '',
    campaignId: '',
  };

  async function seedShared(): Promise<void> {
    await prisma.sermon.create({
      data: {
        id: shared.sermonId,
        rawTitle: 'Faith | Part 1',
        title: 'Faith',
        durationSec: 3600,
        publishedAt: new Date(),
      },
    });
    await prisma.readingPlan.create({
      data: {
        id: shared.planId,
        title: 'Gospels',
        icon: 'book',
        color: 'track-bible',
        tone: 'blue',
        summary: '',
        description: '',
        minutes: 10,
        days: [],
      },
    });
    await prisma.challenge.create({
      data: {
        id: shared.challengeId,
        title: '21 days',
        kind: 'PRAYER',
        days: 21,
        rule: 'pray',
        icon: 'hand-heart',
        color: 'prayer',
        track: 'PRAYER',
      },
    });
    await prisma.verse.create({
      data: {
        id: shared.verseId,
        book: 'PHP',
        chapter: 4,
        verse: 13,
        text: 'I can do all things',
        thought: 'Strength',
      },
    });
    const org = await prisma.organization.create({
      data: {
        name: 'Test Church',
        slug: RUN,
        joinCode: RUN,
        contactEmail: `church${DOMAIN}`,
        campuses: { create: { name: 'Lekki' } },
      },
      include: { campuses: true },
    });
    shared.orgId = org.id;
    shared.campusId = org.campuses[0].id;
    shared.orgChallengeId = (
      await prisma.orgChallenge.create({
        data: {
          orgId: org.id,
          challengeId: shared.challengeId,
          title: '21 days',
          startsOn: new Date('2026-01-01'),
          endsOn: new Date('2026-01-21'),
          createdBy: 'staff',
        },
      })
    ).id;
    shared.campaignId = (
      await prisma.campaign.create({
        data: {
          orgId: org.id,
          createdById: 'staff',
          channel: 'EMAIL',
          body: 'Hello',
          audience: {},
        },
      })
    ).id;
  }

  /**
   * A row in every table with a user relation, all for this one user (so
   * deleting another user can't touch them). Returns the ids of rows that
   * hang off the user's rows (verses of a point, a session's points, …).
   */
  async function seedUser(userId: string) {
    const tag = randomUUID();
    const enc = (text: string, ctx: string) =>
      crypto.encryptFor(userId, text, ctx);
    const day = new Date('2026-06-01');
    const now = new Date();

    await prisma.authIdentity.create({
      data: {
        userId,
        provider: AuthProvider.GOOGLE,
        providerUserId: `${RUN}-seed-${tag}`,
      },
    });
    await prisma.emailToken.create({
      data: {
        userId,
        type: 'RESET_PASSWORD',
        tokenHash: `${RUN}-${tag}`,
        expiresAt: now,
      },
    });
    await prisma.pushToken.create({
      data: {
        userId,
        token: `ExponentPushToken[${tag}]`,
        platform: 'IOS',
      },
    });
    await prisma.preferences.upsert({
      where: { userId },
      create: { userId, prayerSettings: {}, updatedAt: now },
      update: {},
    });
    await prisma.dayTrack.create({
      data: {
        id: randomUUID(),
        userId,
        localDate: day,
        track: 'PRAYER',
        doneAt: now,
      },
    });
    await prisma.graceDay.create({
      data: { id: randomUUID(), userId, localDate: day },
    });
    await prisma.milestoneSeen.create({ data: { userId, days: 7 } });
    await prisma.chapterRead.create({
      data: {
        userId,
        book: 'JHN',
        chapter: 1,
        firstReadAt: now,
        lastReadAt: now,
      },
    });
    await prisma.biblePosition.create({
      data: { userId, book: 'JHN', chapter: 1, updatedAt: now },
    });
    await prisma.highlight.create({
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
    await prisma.bookmark.create({
      data: {
        id: randomUUID(),
        userId,
        book: 'JHN',
        chapter: 3,
        verse: 16,
        createdAt: now,
      },
    });
    const point = await prisma.prayerPoint.create({
      data: {
        id: randomUUID(),
        userId,
        textEnc: await enc('Healing for Grandma', 'prayerPoint.text'),
        themes: ['healing'],
        createdAt: now,
        updatedAt: now,
        verses: {
          create: { book: 'JAS', chapter: 5, verse: 15, suggested: true },
        },
      },
      include: { verses: true },
    });
    const session = await prisma.prayerSession.create({
      data: {
        id: randomUUID(),
        userId,
        localDate: day,
        minutes: 10,
        pointCount: 1,
        noteEnc: await enc('Be still', 'prayerSession.note'),
        startedAt: now,
        finishedAt: now,
        points: { create: { pointId: point.id } },
      },
    });
    await prisma.sermonProgress.create({
      data: { userId, sermonId: shared.sermonId, updatedAt: now },
    });
    await prisma.sermonNote.create({
      data: {
        userId,
        sermonId: shared.sermonId,
        stoodOutEnc: await enc('Faith comes by hearing', 'sermonNote'),
        updatedAt: now,
      },
    });
    await prisma.syncPurge.create({
      data: { userId, purgedRev: 1n, purgedAt: now },
    });
    await prisma.planProgress.create({
      data: {
        userId,
        planId: shared.planId,
        startedAt: now,
        updatedAt: now,
      },
    });
    const inbox = await prisma.inboxItem.create({
      data: {
        id: `srv-${tag}`,
        userId,
        title: 'Hi',
        body: 'Hello',
        href: '/',
      },
    });
    await prisma.pushOutbox.create({
      data: {
        userId,
        inboxItemId: inbox.id,
        kind: 'nudge',
        channelId: 'circles',
        payload: {},
      },
    });
    const circle = await prisma.circle.create({
      data: {
        name: `${RUN} circle`,
        type: 'GROUP',
        maxMembers: 12,
        challengeId: shared.challengeId,
        members: { create: { userId, role: 'DOER', badge: 'OWNER' } },
      },
    });
    await prisma.nudge.create({
      data: {
        circleId: circle.id,
        fromUserId: userId,
        toUserId: userId,
        localDate: day,
      },
    });
    await prisma.gapCover.create({
      data: {
        circleId: circle.id,
        byUserId: userId,
        forUserId: userId,
        forLocalDate: day,
        weekStart: day,
        sessionId: session.id,
      },
    });
    const testimony = await prisma.testimony.create({
      data: {
        circleId: circle.id,
        userId,
        pointId: point.id,
        answeredEnc: await enc('Exams', 'circleTestimony.answered'),
        textEnc: await enc('God answered', 'circleTestimony.text'),
        amens: { create: { userId } },
      },
    });
    const circleRequest = await prisma.circleRequest.create({
      data: {
        circleId: circle.id,
        userId,
        pointId: point.id,
        textEnc: await enc('Pray for my exams', 'circleRequest.text'),
        prayers: { create: { userId, localDate: day } },
      },
    });
    await prisma.userThemeScore.create({
      data: { userId, theme: 'healing', score: 1 },
    });
    await prisma.wordOfTheDay.create({
      data: {
        userId,
        localDate: day,
        verseId: shared.verseId,
        source: 'PERSONAL',
        signals: {},
      },
    });
    await prisma.verseFeedback.create({
      data: { userId, verseId: shared.verseId, kind: 'SAVED' },
    });
    await prisma.userEngagement.create({
      data: { userId, segment: 'ACTIVE' },
    });
    await prisma.orgAdmin.create({
      data: { orgId: shared.orgId, userId, role: 'PASTOR' },
    });
    await prisma.orgMember.create({
      data: {
        orgId: shared.orgId,
        userId,
        campusId: shared.campusId,
        consentedAt: now,
        consentVersion: '2027-01',
        joinedVia: 'code',
      },
    });
    await prisma.orgChallengeMember.create({
      data: { orgChallengeId: shared.orgChallengeId, userId },
    });
    const recipient = await prisma.campaignRecipient.create({
      data: { campaignId: shared.campaignId, userId },
    });
    await prisma.report.create({
      data: {
        reporterId: userId,
        targetType: 'CIRCLE',
        targetId: circle.id,
        reason: 'spam',
      },
    });
    const audit = await prisma.auditLog.create({
      data: {
        actorType: 'STAFF',
        actorId: userId,
        action: `${RUN}.test`,
        targetType: 'user',
        targetId: userId,
      },
    });

    return {
      circleId: circle.id,
      pointVerseId: point.verses[0].id,
      sessionId: session.id,
      pointId: point.id,
      testimonyId: testimony.id,
      requestId: circleRequest.id,
      inboxId: inbox.id,
      recipientId: recipient.id,
      auditId: audit.id,
    };
  }

  const cleanUp = async () => {
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await prisma.circle.deleteMany({ where: { name: { startsWith: RUN } } });
    await prisma.auditLog.deleteMany({ where: { action: `${RUN}.test` } });
    await prisma.organization.deleteMany({ where: { slug: RUN } });
    await prisma.sermon.deleteMany({ where: { id: shared.sermonId } });
    await prisma.readingPlan.deleteMany({ where: { id: shared.planId } });
    await prisma.verse.deleteMany({ where: { id: shared.verseId } });
    await prisma.challenge.deleteMany({ where: { id: shared.challengeId } });
  };

  beforeAll(async () => {
    const p8 = await generateKeyPair('ES256', { extractable: true });
    appleConfig = {
      bundleId: BUNDLE_ID,
      teamId: 'TEAM123456',
      keyId: 'KEY1234567',
      privateKey: await exportPKCS8(p8.privateKey),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, MailWorkerModule],
    })
      .overrideProvider(GoogleAuthService)
      .useValue(new FakeGoogle())
      .overrideProvider(AppleAuthService)
      .useValue(
        new TestApple(appleConfig, undefined, {
          post: applePost,
        } as unknown as AxiosInstance),
      )
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    crypto = app.get(CryptoService);
    transport = app.get<LogTransport>(MAIL_TRANSPORT);
    mailQueue = app.get<Queue>(getQueueToken(MAIL_QUEUE));
    revokeQueue = app.get<Queue<AppleRevokeJobData>>(
      getQueueToken(APPLE_REVOKE_QUEUE),
    );
    await mailQueue.obliterate({ force: true });
    await revokeQueue.obliterate({ force: true });
    await redis.client.flushdb();
    await cleanUp();
    await seedShared();

    userFks = await prisma.$queryRawUnsafe<UserFk[]>(`
      SELECT cl.relname AS "table", a.attname AS "column"
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND c.confrelid = '"User"'::regclass
      ORDER BY 1, 2`);
  });

  afterAll(async () => {
    await cleanUp();
    await mailQueue?.obliterate({ force: true });
    await revokeQueue?.obliterate({ force: true });
    await redis?.client.flushdb();
    await app?.close();
  });

  beforeEach(() => {
    applePost.mockReset();
    applePost.mockResolvedValue({ data: {} });
  });

  afterEach(() => jest.restoreAllMocks());

  it('finds the user relations from the database (sanity check)', () => {
    const names = userFks.map((fk) => `${fk.table}.${fk.column}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'AuthIdentity.userId',
        'CampaignRecipient.userId',
        'Nudge.fromUserId',
        'Nudge.toUserId',
        'GapCover.byUserId',
        'Report.reporterId',
      ]),
    );
    // Same number as the relations to User in the Prisma schema, so the
    // database list is complete (and nothing is missing a foreign key).
    const { models } = (
      prisma as unknown as {
        _runtimeDataModel: {
          models: Record<string, { fields: { kind: string; type: string }[] }>;
        };
      }
    )._runtimeDataModel;
    const relations = Object.entries(models)
      .filter(([name]) => name !== 'User')
      .flatMap(([, m]) => m.fields)
      .filter((f) => f.kind === 'object' && f.type === 'User');
    expect(relations.length).toBeGreaterThan(30);
    expect(names).toHaveLength(relations.length);
  });

  it('deletes every row of the user, keeps others’ data, ends sessions and sends the email', async () => {
    const { email, auth } = await passwordUser();
    const other = await passwordUser();
    const userId = auth.user.id;
    const mine = await seedUser(userId);
    await seedUser(other.auth.user.id);

    // Every table with a user relation has a row for this user: a new
    // table added without seeding a row here fails this line.
    const before = await countsFor(userId);
    const missing = Object.entries(before).filter(([, n]) => n === 0);
    expect(missing).toEqual([]);
    // Reports about this person (by someone else): deleted with the account
    // (Phase 5 review). The other user's report about a circle stays.
    await prisma.report.create({
      data: {
        reporterId: other.auth.user.id,
        targetType: 'USER',
        targetId: userId,
        reason: 'abuse',
      },
    });
    const otherBefore = await countsFor(other.auth.user.id);

    // One wrong password first, so there is a counter to clear.
    await deleteMe(auth.accessToken, { password: 'not it' }).expect(400);
    expect(
      await redis.client.exists(REDIS_KEYS.changePasswordFails(userId)),
    ).toBe(1);

    const res = await deleteMe(auth.accessToken, { password: PASSWORD }).expect(
      200,
    );
    expect(res.body).toEqual({ data: { ok: true } });

    // Every user relation is empty.
    const after = await countsFor(userId);
    expect(Object.entries(after).filter(([, n]) => n !== 0)).toEqual([]);
    expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
    // Rows that hang off the user's rows went too.
    expect(
      await prisma.prayerPointVerse.count({ where: { id: mine.pointVerseId } }),
    ).toBe(0);
    expect(
      await prisma.prayerSessionPoint.count({
        where: { sessionId: mine.sessionId },
      }),
    ).toBe(0);
    expect(
      await prisma.testimonyAmen.count({
        where: { testimonyId: mine.testimonyId },
      }),
    ).toBe(0);
    expect(
      await prisma.requestPrayer.count({
        where: { requestId: mine.requestId },
      }),
    ).toBe(0);
    // They were alone in their circle, so it went too (block 4.5 handover).
    expect(
      await prisma.circleMember.count({ where: { circleId: mine.circleId } }),
    ).toBe(0);
    expect(
      await prisma.circle.findUnique({ where: { id: mine.circleId } }),
    ).toBeNull();

    // Rows that outlive the user keep their place without it.
    expect(
      await prisma.campaignRecipient.findUnique({
        where: { id: mine.recipientId },
      }),
    ).toMatchObject({ userId: null, campaignId: shared.campaignId });
    expect(
      await prisma.auditLog.findUnique({ where: { id: mine.auditId } }),
    ).toMatchObject({ actorId: null, targetId: null });

    // Reports about them went too; reports they made cascaded (counted above).
    expect(
      await prisma.report.count({
        where: { targetType: 'USER', targetId: userId },
      }),
    ).toBe(0);

    // The other user is untouched (but for their report about this user).
    const otherAfter = await countsFor(other.auth.user.id);
    expect(otherAfter).toEqual({
      ...otherBefore,
      'Report.reporterId': otherBefore['Report.reporterId'] - 1,
    });
    await getMe(other.auth.accessToken).expect(200);

    // Sessions, tokens and the user's Redis keys are gone.
    expectError(await getMe(auth.accessToken), 401, 'SESSION_EXPIRED');
    expectError(
      await authPost('refresh', { refreshToken: auth.refreshToken }),
      401,
      'SESSION_EXPIRED',
    );
    expect(await redis.client.exists(REDIS_KEYS.userSessions(userId))).toBe(0);
    expect(
      await redis.client.exists(REDIS_KEYS.changePasswordFails(userId)),
    ).toBe(0);
    expect(
      (crypto as unknown as { cache: Map<string, unknown> }).cache.has(userId),
    ).toBe(false);

    // The account-deleted email.
    const mail = await transport.waitFor(
      (e) => e.to === email && e.subject === DELETED_SUBJECT,
    );
    expect(mail.text).toContain('Treasure');

    // Signing in fails; signing up again makes a fresh account.
    expectError(
      await authPost('sign-in', { email, password: PASSWORD }),
      401,
      'WRONG_CREDENTIALS',
    );
    const again = dataOf<AuthResult>(
      await authPost('sign-up', {
        name: 'Treasure Again',
        email,
        password: PASSWORD,
      }).expect(201),
    );
    expect(again.user.id).not.toBe(userId);
    expect(again.user.emailVerified).toBe(false);
    const fresh = await countsFor(again.user.id);
    // Only what sign-up makes: preferences and a verify link.
    expect(
      Object.fromEntries(Object.entries(fresh).filter(([, n]) => n > 0)),
    ).toEqual({ 'EmailToken.userId': 1, 'Preferences.userId': 1 });
  });

  it('hands an owner’s circles over: the oldest admin, then the oldest member; tells the new owner', async () => {
    const owner = await passwordUser();
    const [early, adminLate, adminLater, only] = await Promise.all([
      passwordUser(),
      passwordUser(),
      passwordUser(),
      passwordUser(),
    ]);
    const ownerId = owner.auth.user.id;
    const t0 = Date.now() - 60_000;
    const at = (s: number) => new Date(t0 + s * 1000);

    // Circle A: an early plain member, two admins who joined later.
    const withAdmins = await prisma.circle.create({
      data: {
        name: `${RUN} handover admins`,
        type: 'FAMILY',
        maxMembers: 12,
        members: {
          create: [
            { userId: ownerId, role: 'DOER', badge: 'OWNER', joinedAt: at(0) },
            { userId: early.auth.user.id, role: 'DOER', joinedAt: at(1) },
            {
              userId: adminLater.auth.user.id,
              role: 'DOER',
              badge: 'ADMIN',
              joinedAt: at(3),
            },
            {
              userId: adminLate.auth.user.id,
              role: 'SUPPORTER',
              badge: 'ADMIN',
              joinedAt: at(2),
            },
          ],
        },
      },
    });
    // Circle B: no admins, so the oldest member.
    const noAdmins = await prisma.circle.create({
      data: {
        name: `${RUN} handover members`,
        type: 'PARTNER',
        maxMembers: 2,
        members: {
          create: [
            { userId: ownerId, role: 'DOER', badge: 'OWNER', joinedAt: at(0) },
            { userId: only.auth.user.id, role: 'DOER', joinedAt: at(1) },
          ],
        },
      },
    });
    // Circle C: they're a plain member; nothing changes but their row.
    const theirs = await prisma.circle.create({
      data: {
        name: `${RUN} handover not mine`,
        type: 'GROUP',
        maxMembers: 12,
        members: {
          create: [
            {
              userId: early.auth.user.id,
              role: 'DOER',
              badge: 'OWNER',
              joinedAt: at(0),
            },
            { userId: ownerId, role: 'DOER', joinedAt: at(1) },
          ],
        },
      },
    });

    await deleteMe(owner.auth.accessToken, { password: PASSWORD }).expect(200);

    const membersOf = (circleId: string) =>
      prisma.circleMember.findMany({
        where: { circleId, leftAt: null },
        orderBy: { joinedAt: 'asc' },
        select: { userId: true, badge: true },
      });
    expect(await membersOf(withAdmins.id)).toEqual([
      { userId: early.auth.user.id, badge: null },
      { userId: adminLate.auth.user.id, badge: 'OWNER' },
      { userId: adminLater.auth.user.id, badge: 'ADMIN' },
    ]);
    expect(await membersOf(noAdmins.id)).toEqual([
      { userId: only.auth.user.id, badge: 'OWNER' },
    ]);
    expect(await membersOf(theirs.id)).toEqual([
      { userId: early.auth.user.id, badge: 'OWNER' },
    ]);
    // No row of the deleted user is left anywhere, left or not.
    expect(
      await prisma.circleMember.count({ where: { userId: ownerId } }),
    ).toBe(0);

    // The new owners are told (and nobody else).
    const ownerNotes = await prisma.pushOutbox.findMany({
      where: {
        kind: 'circleOwner',
        circleId: { in: [withAdmins.id, noAdmins.id, theirs.id] },
      },
      select: { userId: true, circleId: true },
    });
    expect(ownerNotes).toEqual(
      expect.arrayContaining([
        { userId: adminLate.auth.user.id, circleId: withAdmins.id },
        { userId: only.auth.user.id, circleId: noAdmins.id },
      ]),
    );
    expect(ownerNotes).toHaveLength(2);
    expect(
      await prisma.inboxItem.findFirst({
        where: { userId: adminLate.auth.user.id },
        select: { title: true },
      }),
    ).toEqual({ title: `You now look after ${RUN} handover admins` });
  });

  describe('password confirmation', () => {
    it('refuses a wrong password with 400, keeps the user signed in, and pauses after 5', async () => {
      const { auth } = await passwordUser();
      const res = await deleteMe(auth.accessToken, { password: 'wrong one' });
      expectError(res, 400, 'WRONG_PASSWORD');
      expect(errorOf(res).message).toBe("That isn't your current password");
      await getMe(auth.accessToken).expect(200);

      for (let i = 0; i < 4; i++) {
        expectError(
          await deleteMe(auth.accessToken, { password: `wrong ${i}` }),
          400,
          'WRONG_PASSWORD',
        );
      }
      // Paused now, even with the right password; nothing deleted.
      expectError(
        await deleteMe(auth.accessToken, { password: PASSWORD }),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      // The counter is shared with change password.
      expectError(
        await bearer(http().post('/v1/me/password'), auth.accessToken).send({
          currentPassword: PASSWORD,
          newPassword: 'evening psalms by lamplight 3',
        }),
        429,
        'TOO_MANY_ATTEMPTS',
      );
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(1);
      await getMe(auth.accessToken).expect(200);
    });

    it('asks a password account for its password, not a provider sign-in', async () => {
      const { auth } = await passwordUser();
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'google',
          idToken: JSON.stringify({ sub: 'x' }),
        }),
        400,
        'CONFIRM_WITH_PASSWORD',
      );
      // Nothing usable (an empty body, or only unknown keys): asked for the password.
      for (const body of [{}, { confirm: 'DELETE' }]) {
        const res = await deleteMe(auth.accessToken, body);
        expectError(res, 400, 'CONFIRM_WITH_PASSWORD');
        expect(errorOf(res).message).toBe(
          'Please enter your password to delete your account.',
        );
      }
      const noBody = await bearer(http().delete('/v1/me'), auth.accessToken);
      expectError(noBody, 400, 'CONFIRM_WITH_PASSWORD');
      expectError(
        await deleteMe(auth.accessToken, { password: '' }),
        400,
        'VALIDATION_FAILED',
      );
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(1);
    });

    it('needs a session', async () => {
      await http().delete('/v1/me').send({ password: PASSWORD }).expect(401);
    });

    it('deletes nothing and answers 503 when sessions can’t be revoked', async () => {
      const { auth } = await passwordUser();
      const seeded = await seedUser(auth.user.id);
      const before = await countsFor(auth.user.id);
      jest
        .spyOn(app.get(SessionService), 'revokeAll')
        .mockRejectedValueOnce(new Error('Redis down'));

      expectError(
        await deleteMe(auth.accessToken, { password: PASSWORD }),
        503,
        'AUTH_UNAVAILABLE',
      );
      expect(await countsFor(auth.user.id)).toEqual(before);
      expect(
        await prisma.auditLog.findUnique({ where: { id: seeded.auditId } }),
      ).toMatchObject({ actorId: auth.user.id });
      await getMe(auth.accessToken).expect(200);
      // Trying again works.
      await deleteMe(auth.accessToken, { password: PASSWORD }).expect(200);
    });
  });

  describe('Google-only account', () => {
    it('deletes with a fresh Google sign-in for the linked identity', async () => {
      const { sub, auth } = await socialUser(AuthProvider.GOOGLE);
      expectError(
        await deleteMe(auth.accessToken, { password: 'anything' }),
        400,
        'CONFIRM_WITH_PROVIDER',
      );
      // An empty body (or none) asks for a Google / Apple sign-in, not a
      // password this account doesn't have.
      const empty = await deleteMe(auth.accessToken, {});
      expectError(empty, 400, 'CONFIRM_WITH_PROVIDER');
      expect(errorOf(empty).message).toBe(
        'You sign in with Google or Apple, so please confirm by signing in with it again.',
      );
      expectError(
        await bearer(http().delete('/v1/me'), auth.accessToken),
        400,
        'CONFIRM_WITH_PROVIDER',
      );
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'apple',
          identityToken: JSON.stringify({ sub }),
        }),
        400,
        'PROVIDER_NOT_LINKED',
      );
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'google',
          idToken: 'bad',
        }),
        400,
        'REAUTH_FAILED',
      );
      const other = await deleteMe(auth.accessToken, {
        provider: 'google',
        idToken: JSON.stringify({ sub: `${sub}-someone-else` }),
      });
      expectError(other, 400, 'REAUTH_FAILED');
      expect(errorOf(other).message).toContain('Google');
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(1);
      await getMe(auth.accessToken).expect(200);

      await deleteMe(auth.accessToken, {
        provider: 'google',
        idToken: JSON.stringify({ sub }),
      }).expect(200);
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(0);
      expect(
        await prisma.authIdentity.count({ where: { providerUserId: sub } }),
      ).toBe(0);
      await getMe(auth.accessToken).expect(401);
      expect(applePost).not.toHaveBeenCalled();
    });
  });

  describe('fresh provider sign-in', () => {
    const issuedAgo = (sub: string, sec: number) =>
      JSON.stringify({ sub, issuedAt: Math.floor(Date.now() / 1000) - sec });

    it('Google: a sign-in older than 5 minutes is REAUTH_FAILED and deletes nothing', async () => {
      const { sub, auth } = await socialUser(AuthProvider.GOOGLE);
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'google',
          idToken: issuedAgo(sub, 5 * 60 + 30),
        }),
        400,
        'REAUTH_FAILED',
      );
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(1);
      await getMe(auth.accessToken).expect(200);
      await deleteMe(auth.accessToken, {
        provider: 'google',
        idToken: issuedAgo(sub, 60),
      }).expect(200);
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(0);
    });

    it('Apple: a sign-in older than 5 minutes is REAUTH_FAILED and Apple is never called', async () => {
      const { sub, auth } = await socialUser(
        AuthProvider.APPLE,
        `apple-refresh-${RUN}-stale`,
      );
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'apple',
          identityToken: issuedAgo(sub, 3600),
        }),
        400,
        'REAUTH_FAILED',
      );
      expect(applePost).not.toHaveBeenCalled();
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(1);
      await deleteMe(auth.accessToken, {
        provider: 'apple',
        identityToken: issuedAgo(sub, 10),
      }).expect(200);
      expect(applePost).toHaveBeenCalledTimes(1);
    });
  });

  describe('Apple-linked account', () => {
    it('revokes the stored Apple token with Apple, then deletes', async () => {
      const token = `apple-refresh-${RUN}-ok`;
      const { sub, auth } = await socialUser(AuthProvider.APPLE, token);
      expectError(
        await deleteMe(auth.accessToken, {
          provider: 'apple',
          identityToken: JSON.stringify({ sub: 'another-apple-id' }),
        }),
        400,
        'REAUTH_FAILED',
      );
      expect(applePost).not.toHaveBeenCalled();

      await deleteMe(auth.accessToken, {
        provider: 'apple',
        identityToken: JSON.stringify({ sub }),
      }).expect(200);

      expect(applePost).toHaveBeenCalledTimes(1);
      const [url, body] = applePost.mock.calls[0] as [string, string];
      expect(url).toBe(APPLE_REVOKE_URL);
      expect(Object.fromEntries(new URLSearchParams(body))).toMatchObject({
        client_id: BUNDLE_ID,
        token,
        token_type_hint: 'refresh_token',
      });
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(0);
      expect(await revokeQueue.count()).toBe(0);
    });

    it('still deletes when Apple fails, and queues a retry that never shows the token', async () => {
      const token = `apple-refresh-${RUN}-retry`;
      const { sub, auth } = await socialUser(AuthProvider.APPLE, token);
      applePost.mockRejectedValue(
        Object.assign(new Error(`Request failed ${token}`), {
          isAxiosError: true,
          response: { status: 503, data: { error: 'server_error' } },
        }),
      );
      const logged: unknown[] = [];
      for (const level of [
        'log',
        'warn',
        'error',
        'debug',
        'verbose',
      ] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((...args: unknown[]) => {
            logged.push(...args);
          });
      }

      await deleteMe(auth.accessToken, {
        provider: 'apple',
        identityToken: JSON.stringify({ sub }),
      }).expect(200);

      expect(applePost).toHaveBeenCalledTimes(1);
      expect(await prisma.user.count({ where: { id: auth.user.id } })).toBe(0);
      expect(logged.some((l) => String(l).includes('queuing a retry'))).toBe(
        true,
      );
      expect(JSON.stringify(logged.map(String))).not.toContain(token);

      const jobs = await revokeQueue.getJobs(['waiting', 'delayed']);
      expect(jobs).toHaveLength(1);
      const job = jobs[0];
      expect(JSON.stringify(job.data)).not.toContain(token);
      expect(job.data.userId).toBe(auth.user.id);
      expect(job.opts).toMatchObject({
        attempts: 8,
        removeOnComplete: true,
      });
      // Nothing in Redis holds the plain token.
      // (keys() returns full names; the client adds its prefix again.)
      const keys = (await redis.client.keys('*')).map((k) =>
        k.slice(REDIS_KEY_PREFIX.length),
      );
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        if ((await redis.client.type(key)) === 'hash') {
          const hash = await redis.client.hgetall(key);
          expect(JSON.stringify(hash)).not.toContain(token);
        }
      }

      // The worker's processor revokes the right token once Apple is back.
      applePost.mockReset();
      applePost.mockResolvedValue({ data: {} });
      const processor = new AppleRevokeProcessor(
        app.get(AppleAuthService),
        crypto,
      );
      await processor.process(job as Job<AppleRevokeJobData>);
      const [url, body] = applePost.mock.calls[0] as [string, string];
      expect(url).toBe(APPLE_REVOKE_URL);
      expect(new URLSearchParams(body).get('token')).toBe(token);
      expect(JSON.stringify(logged.map(String))).not.toContain(token);
      await job.remove();
    });
  });
});
