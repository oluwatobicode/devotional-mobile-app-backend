import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { hashPassword } from '../src/common/utils/password';
import { PushProcessor } from '../src/jobs/push.job';
import { PUSH_JOB } from '../src/jobs/push.queue';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import type {
  Actor,
  NotificationKind,
  NotificationParams,
} from '../src/modules/notifications/notification-kinds';
import {
  NotificationsService,
  type PushPayload,
} from '../src/modules/notifications/notifications.service';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import {
  PUSH_CLAIM_TIMEOUT_MS,
  PUSH_MAX_ATTEMPTS,
  PushSenderService,
  RECEIPT_DELAY_MS,
} from '../src/modules/notifications/push-sender.service';
import { milestoneInboxId } from '../src/modules/sync/appliers/milestone.applier';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import type { InboxItemView, InboxPage } from '../src/types/inbox.types';
import type { PullResult, PushResult } from '../src/types/sync.types';

/** Block 4.3: notify in the caller's transaction, the push sender, batching, receipts, inbox. */

jest.setTimeout(60_000);

const DOMAIN = '@notifications-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);
const MIN = 60_000;

/** Stands in for Expo: records every message, answers with tickets and receipts we choose. */
class FakePushProvider extends PushProvider {
  sent: PushMessage[] = [];
  sendCalls = 0;
  /** The ticket for each message (default: ok, id = `ticket-<n>`). */
  ticketFor: (m: PushMessage, n: number) => PushTicket = (_m, n) => ({
    status: 'ok',
    id: `ticket-${n}`,
  });
  receipts = new Map<string, PushReceipt>();
  /** Makes each send slow, so two workers overlap. */
  delayMs = 0;

  async send(messages: PushMessage[]): Promise<PushTicket[]> {
    this.sendCalls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return messages.map((m) => {
      this.sent.push(m);
      return this.ticketFor(m, this.sent.length);
    });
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
    this.sendCalls = 0;
    this.ticketFor = (_m, n) => ({ status: 'ok', id: `ticket-${n}` });
    this.receipts.clear();
    this.delayMs = 0;
  }
}

describe('Notifications, push sender and inbox (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let notifications: NotificationsService;
  let sender: PushSenderService;
  const fake = new FakePushProvider();
  let counter = 0;
  let tokenCounter = 0;

  const http = () => request(app.getHttpServer());

  interface TestUser {
    userId: string;
    name: string;
    phoneA: string;
    phoneB: string;
    actor: Actor;
  }

  async function newUser(name = 'Ada'): Promise<TestUser> {
    const user = await prisma.user.create({
      data: newUserData(app.get(CryptoService), {
        email: `u-${++counter}-${RUN}${DOMAIN}`,
        name,
        passwordHash: await hashPassword(PASSWORD),
      }),
    });
    // The app's default for "Circle activity" is off; these people turned it on.
    await prisma.preferences.update({
      where: { userId: user.id },
      data: { notifyCircles: true },
    });
    const auth = app.get(AuthService);
    const a = await auth.startSession(user, { platform: 'ios' });
    const b = await auth.startSession(user, { platform: 'android' });
    return {
      userId: user.id,
      name,
      phoneA: a.accessToken,
      phoneB: b.accessToken,
      actor: { id: user.id, name },
    };
  }

  async function addToken(userId: string): Promise<string> {
    const token = `ExponentPushToken[${RUN}-${++tokenCounter}]`;
    await prisma.pushToken.create({
      data: { userId, token, platform: 'IOS' },
    });
    return token;
  }

  async function newCircle(
    members: { userId: string; notifyNudges?: boolean; leftAt?: Date }[],
  ): Promise<{ id: string; name: string }> {
    const circle = await prisma.circle.create({
      data: {
        name: `Family prayer altar ${RUN}`,
        type: 'FAMILY',
        maxMembers: 12,
      },
    });
    for (const m of members) {
      await prisma.circleMember.create({
        data: {
          circleId: circle.id,
          userId: m.userId,
          role: 'DOER',
          notifyNudges: m.notifyNudges ?? true,
          leftAt: m.leftAt ?? null,
        },
      });
    }
    return circle;
  }

  /** `notify` in its own transaction, as a feature's action would call it. */
  const notifyNow = <K extends NotificationKind>(
    kind: K,
    to: string | string[],
    params: NotificationParams[K],
    now?: Date,
  ) =>
    prisma.$transaction((tx) =>
      notifications.notify(tx, { kind, to, params, now }),
    );

  const nudge = (
    circle: { id: string; name: string },
    from: Actor,
  ): NotificationParams['nudge'] => ({
    circleId: circle.id,
    circleName: circle.name,
    from,
    day: 8,
    minutes: 30,
  });

  const outboxOf = (userId: string) =>
    prisma.pushOutbox.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  const inboxOf = (userId: string) =>
    prisma.inboxItem.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });

  const syncPush = async (token: string, changes: unknown[]) => {
    const res = await http()
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${token}`)
      .send({ changes });
    expect(res.status).toBe(200);
    return (res.body as { data: PushResult }).data;
  };
  const syncPull = async (token: string, since = '0') => {
    const res = await http()
      .get(`/v1/sync/pull?since=${since}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    return (res.body as { data: PullResult }).data;
  };
  const getInbox = (token: string, query = '') =>
    http().get(`/v1/me/inbox${query}`).set('Authorization', `Bearer ${token}`);

  const cleanUsers = () =>
    prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });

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
    notifications = app.get(NotificationsService);
    sender = app.get(PushSenderService);
    await cleanUsers();
  });

  beforeEach(async () => {
    fake.reset();
    // Each test sends only its own rows.
    await prisma.pushOutbox.deleteMany({});
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.circle.deleteMany({
        where: { name: { endsWith: RUN } },
      });
      await cleanUsers();
    }
    await redis?.client.flushdb();
    await app?.close();
  });

  describe('notify runs in the caller’s transaction', () => {
    it('an action that fails leaves no inbox item and no outbox row', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);

      await expect(
        prisma.$transaction(async (tx) => {
          await notifications.notify(tx, {
            kind: 'nudge',
            to: ada.userId,
            params: nudge(circle, bisi.actor),
          });
          // Written, then the action fails.
          expect(
            await tx.pushOutbox.count({ where: { userId: ada.userId } }),
          ).toBe(1);
          throw new Error('the nudge could not be saved');
        }),
      ).rejects.toThrow('the nudge could not be saved');

      expect(await outboxOf(ada.userId)).toEqual([]);
      expect(await inboxOf(ada.userId)).toEqual([]);
    });

    it('an action that saves makes one inbox item and one push in the app’s shape', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const token = await addToken(ada.userId);
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);

      const [outcome] = await notifyNow(
        'nudge',
        ada.userId,
        nudge(circle, bisi.actor),
      );
      expect(outcome).toMatchObject({
        userId: ada.userId,
        result: 'created',
      });
      expect(outcome.inboxItemId).toMatch(/^srv-/);

      // The worker's processor runs the sender.
      const processor = new PushProcessor({} as Queue, sender);
      expect(
        await processor.process({ name: PUSH_JOB.SEND } as Job),
      ).toMatchObject({ sent: 1 });

      expect(fake.sent).toEqual([
        {
          to: token,
          title: 'Bisi nudged you',
          body: `${circle.name} · Day 8. Your 30 minutes are waiting.`,
          channelId: 'circles',
          data: {
            url: `/circles/${circle.id}`,
            inboxItem: expect.objectContaining({
              id: outcome.inboxItemId,
              title: 'Bisi nudged you',
              href: `/circles/${circle.id}`,
              avatar: { letter: 'B', color: expect.any(String) as string },
            }) as unknown,
          },
        },
      ]);
      const [row] = await outboxOf(ada.userId);
      expect(row).toMatchObject({
        status: 'SENT',
        attempts: 1,
        tickets: [{ id: 'ticket-1', token }],
      });
      expect(row.settledAt).not.toBeNull();
    });
  });

  describe('switches, checked when the push is sent', () => {
    it('global switch off, circle switch off, or left the circle → SKIPPED; the inbox still has it', async () => {
      const bisi = await newUser('Bisi');
      const off = await newUser('Off');
      const circleOff = await newUser('CircleOff');
      const gone = await newUser('Gone');
      const on = await newUser('On');
      for (const u of [off, circleOff, gone, on]) await addToken(u.userId);
      const circle = await newCircle([
        { userId: bisi.userId },
        { userId: off.userId },
        { userId: circleOff.userId, notifyNudges: false },
        { userId: gone.userId, leftAt: new Date() },
        { userId: on.userId },
      ]);

      await notifyNow(
        'nudge',
        [off.userId, circleOff.userId, gone.userId, on.userId],
        nudge(circle, bisi.actor),
      );
      // Turned off after the nudge, before the send: still skipped.
      await syncPush(off.phoneA, [
        {
          type: 'preferences',
          op: 'upsert',
          data: {
            notifications: {
              dailyReminder: true,
              streakAlerts: true,
              circleActivity: false,
            },
            updatedAt: new Date().toISOString(),
          },
        },
      ]);

      expect(await sender.sendDue()).toMatchObject({ sent: 1, skipped: 3 });
      expect(fake.sent.map((m) => m.title)).toEqual(['Bisi nudged you']);
      const statusOf = async (u: TestUser) => {
        const [row] = await outboxOf(u.userId);
        return { status: row.status, error: row.error };
      };
      expect(await statusOf(off)).toEqual({
        status: 'SKIPPED',
        error: 'SWITCHED_OFF',
      });
      expect(await statusOf(circleOff)).toEqual({
        status: 'SKIPPED',
        error: 'CIRCLE_SWITCHED_OFF',
      });
      expect(await statusOf(gone)).toEqual({
        status: 'SKIPPED',
        error: 'NOT_A_MEMBER',
      });
      expect(await statusOf(on)).toEqual({ status: 'SENT', error: null });
      expect(await inboxOf(off.userId)).toHaveLength(1);
    });

    it('no device → SKIPPED; an invite ignores the circle switch', async () => {
      const seun = await newUser('Seun');
      const ada = await newUser('Ada');
      await syncPush(ada.phoneA, [
        {
          type: 'preferences',
          op: 'upsert',
          data: {
            notifications: {
              dailyReminder: true,
              streakAlerts: true,
              circleActivity: false,
            },
            updatedAt: new Date().toISOString(),
          },
        },
      ]);
      const invite: NotificationParams['invite'] = {
        from: seun.actor,
        circleName: 'Lekki Youth cell',
        members: 9,
        challengeTitle: '21 Days of Prayer',
      };
      await notifyNow('invite', ada.userId, invite);
      await sender.sendDue();
      expect((await outboxOf(ada.userId))[0]).toMatchObject({
        status: 'SKIPPED',
        error: 'NO_DEVICE',
      });

      await addToken(ada.userId);
      await notifyNow('invite', ada.userId, invite);
      await sender.sendDue();
      expect(fake.sent.map((m) => m.title)).toEqual(['Seun invited you']);
    });
  });

  describe('batching: "prayed for your request"', () => {
    it('three prayers in 15 minutes → one push "X and 2 others…", one inbox line', async () => {
      const asker = await newUser('Asker');
      const mummy = await newUser('Mummy');
      const tobi = await newUser('Tobi');
      const bisi = await newUser('Bisi');
      await addToken(asker.userId);
      const circle = await newCircle(
        [asker, mummy, tobi, bisi].map((u) => ({ userId: u.userId })),
      );
      const prayed = (from: Actor): NotificationParams['requestPrayed'] => ({
        circleId: circle.id,
        circleName: circle.name,
        requestId: `req-${RUN}`,
        from,
      });
      const t0 = new Date();
      const at = (minutes: number) => new Date(t0.getTime() + minutes * MIN);

      const [first] = await notifyNow(
        'requestPrayed',
        asker.userId,
        prayed(mummy.actor),
        t0,
      );
      const [second] = await notifyNow(
        'requestPrayed',
        asker.userId,
        prayed(tobi.actor),
        at(4),
      );
      // The same person again changes nothing.
      await notifyNow('requestPrayed', asker.userId, prayed(tobi.actor), at(5));
      const [third] = await notifyNow(
        'requestPrayed',
        asker.userId,
        prayed(bisi.actor),
        at(9),
      );
      expect(first.result).toBe('created');
      expect([second.result, third.result]).toEqual(['batched', 'batched']);
      expect(new Set([first, second, third].map((o) => o.outboxId)).size).toBe(
        1,
      );
      expect(
        new Set([first, second, third].map((o) => o.inboxItemId)).size,
      ).toBe(1);

      // Still inside the window: nothing goes.
      expect(await sender.sendDue(at(14))).toMatchObject({ sent: 0 });
      expect(fake.sent).toEqual([]);

      const result = await sender.sendDue(at(15));
      expect(result).toMatchObject({ sent: 1 });
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]).toMatchObject({
        title: 'Mummy and 2 others prayed for your request',
        data: {
          inboxItem: {
            id: first.inboxItemId,
            title: 'Mummy and 2 others prayed for your request',
          },
        },
      });
      const rows = await outboxOf(asker.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: 'SENT',
        batchKey: `prayed:req-${RUN}`,
        batchCount: 3,
      });
      expect(rows[0].sendAfter.getTime()).toBe(at(15).getTime());
      const inbox = await inboxOf(asker.userId);
      expect(inbox).toHaveLength(1);
      expect(inbox[0].title).toBe('Mummy and 2 others prayed for your request');

      // After it was sent, the next prayer starts a new window (and a new line).
      const [fourth] = await notifyNow(
        'requestPrayed',
        asker.userId,
        prayed(mummy.actor),
        at(16),
      );
      expect(fourth.result).toBe('created');
      expect(fourth.outboxId).not.toBe(first.outboxId);
      const next = await prisma.pushOutbox.findUniqueOrThrow({
        where: { id: fourth.outboxId! },
      });
      expect(next).toMatchObject({ status: 'PENDING', batchCount: 1 });
      expect(next.sendAfter.getTime()).toBe(at(31).getTime());
    });

    it('a merge brings a read item back as unread with the new text', async () => {
      const asker = await newUser('Asker');
      const mummy = await newUser('Mummy');
      const tobi = await newUser('Tobi');
      const circle = await newCircle(
        [asker, mummy, tobi].map((u) => ({ userId: u.userId })),
      );
      const prayed = (from: Actor): NotificationParams['requestPrayed'] => ({
        circleId: circle.id,
        circleName: circle.name,
        requestId: `req2-${RUN}`,
        from,
      });
      const [first] = await notifyNow(
        'requestPrayed',
        asker.userId,
        prayed(mummy.actor),
      );
      await syncPush(asker.phoneA, [
        {
          type: 'inboxItem',
          op: 'upsert',
          data: { id: first.inboxItemId, readAt: new Date().toISOString() },
        },
      ]);
      await notifyNow('requestPrayed', asker.userId, prayed(tobi.actor));
      const res = await getInbox(asker.phoneB).expect(200);
      expect((res.body as { data: InboxPage }).data.items).toEqual([
        expect.objectContaining({
          id: first.inboxItemId,
          title: 'Mummy and 1 other prayed for your request',
          read: false,
        }),
      ]);
    });
  });

  describe('dead tokens', () => {
    it('a DeviceNotRegistered receipt removes the token; other devices keep theirs', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const live = await addToken(ada.userId);
      const dead = await addToken(ada.userId);
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);
      fake.ticketFor = (m) => ({ status: 'ok', id: `t-${m.to}` });

      const t0 = new Date();
      await notifyNow('nudge', ada.userId, nudge(circle, bisi.actor), t0);
      await sender.sendDue(t0);
      expect(fake.sent.map((m) => m.to).sort()).toEqual([live, dead].sort());

      fake.receipts.set(`t-${live}`, { status: 'ok' });
      fake.receipts.set(`t-${dead}`, {
        status: 'error',
        error: 'DeviceNotRegistered',
      });

      // Too early: receipts are read 15 minutes after the send.
      expect(await sender.checkReceipts(t0)).toEqual({
        checked: 0,
        removedTokens: 0,
      });
      const later = new Date(t0.getTime() + RECEIPT_DELAY_MS + 1000);
      expect(await sender.checkReceipts(later)).toEqual({
        checked: 1,
        removedTokens: 1,
      });

      const tokens = await prisma.pushToken.findMany({
        where: { userId: ada.userId },
      });
      expect(tokens.map((t) => t.token)).toEqual([live]);
      const [row] = await outboxOf(ada.userId);
      expect(row.receiptsCheckedAt).not.toBeNull();
      expect(row.tickets).toBeNull();
      // Read once: a second run finds nothing.
      expect(await sender.checkReceipts(later)).toEqual({
        checked: 0,
        removedTokens: 0,
      });
    });

    it('a DeviceNotRegistered ticket at send time removes the token at once', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const dead = await addToken(ada.userId);
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);
      fake.ticketFor = () => ({
        status: 'error',
        error: 'DeviceNotRegistered',
        retryable: false,
      });
      await notifyNow('nudge', ada.userId, nudge(circle, bisi.actor));
      await sender.sendDue();
      expect(
        await prisma.pushToken.findUnique({ where: { token: dead } }),
      ).toBeNull();
      expect((await outboxOf(ada.userId))[0]).toMatchObject({
        status: 'SKIPPED',
        error: 'NO_DEVICE',
      });
    });
  });

  describe('retries', () => {
    it('a failing send is retried with backoff, then FAILED after 5 tries', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      await addToken(ada.userId);
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);
      fake.ticketFor = () => ({
        status: 'error',
        error: 'HTTP_503',
        retryable: true,
      });

      let now = new Date();
      await notifyNow('nudge', ada.userId, nudge(circle, bisi.actor), now);
      const delays: number[] = [];
      for (let attempt = 1; attempt <= PUSH_MAX_ATTEMPTS; attempt++) {
        const result = await sender.sendDue(now);
        const [row] = await outboxOf(ada.userId);
        expect(row.attempts).toBe(attempt);
        if (attempt < PUSH_MAX_ATTEMPTS) {
          expect(result).toMatchObject({ retrying: 1 });
          expect(row).toMatchObject({ status: 'PENDING', error: 'HTTP_503' });
          delays.push(row.sendAfter.getTime() - now.getTime());
          // Not due before its backoff.
          expect(
            await sender.sendDue(new Date(row.sendAfter.getTime() - 1)),
          ).toMatchObject({
            sent: 0,
            retrying: 0,
          });
          now = row.sendAfter;
        } else {
          expect(result).toMatchObject({ failed: 1 });
          expect(row).toMatchObject({ status: 'FAILED', error: 'HTTP_503' });
          expect(row.settledAt).not.toBeNull();
        }
      }
      expect(delays).toEqual([30_000, 60_000, 120_000, 240_000]);
      expect(fake.sendCalls).toBe(PUSH_MAX_ATTEMPTS);
      // FAILED is final.
      await sender.sendDue(new Date(now.getTime() + 60 * MIN));
      expect(fake.sendCalls).toBe(PUSH_MAX_ATTEMPTS);
    });

    it('a final error fails at once', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      await addToken(ada.userId);
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);
      fake.ticketFor = () => ({
        status: 'error',
        error: 'MessageTooBig',
        retryable: false,
      });
      await notifyNow('nudge', ada.userId, nudge(circle, bisi.actor));
      await sender.sendDue();
      expect((await outboxOf(ada.userId))[0]).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        error: 'MessageTooBig',
      });
    });
  });

  describe('several workers', () => {
    it('two workers sending at once never send a row twice', async () => {
      const bisi = await newUser('Bisi');
      const users: TestUser[] = [];
      for (let i = 0; i < 6; i++) users.push(await newUser(`R${i}`));
      for (const u of users) await addToken(u.userId);
      const circle = await newCircle(
        [bisi, ...users].map((u) => ({ userId: u.userId })),
      );
      // 6 people × 40 nudges = 240 rows: more than two claim batches.
      for (let i = 0; i < 40; i++) {
        await notifyNow(
          'nudge',
          users.map((u) => u.userId),
          nudge(circle, bisi.actor),
        );
      }
      fake.delayMs = 30;

      const second = new PushSenderService(prisma, fake);
      const [a, b] = await Promise.all([sender.sendDue(), second.sendDue()]);
      expect(a.sent + b.sent).toBe(240);
      expect(a.sent).toBeGreaterThan(0);
      expect(b.sent).toBeGreaterThan(0);

      const ids = fake.sent.map(
        (m) => (m.data as PushPayload['data']).inboxItem!.id,
      );
      expect(ids).toHaveLength(240);
      expect(new Set(ids).size).toBe(240);
      expect(
        await prisma.pushOutbox.count({ where: { status: { not: 'SENT' } } }),
      ).toBe(0);
    });

    it('a row left SENDING by a dead worker is taken back after 2 minutes, and the old claim can’t overwrite it', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      await addToken(ada.userId);
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);
      const t0 = new Date();
      await notifyNow('nudge', ada.userId, nudge(circle, bisi.actor), t0);
      // A worker claimed it, then died.
      await prisma.pushOutbox.updateMany({
        where: { userId: ada.userId },
        data: { status: 'SENDING', claimedAt: t0, attempts: 1 },
      });
      expect(await sender.sendDue(new Date(t0.getTime() + MIN))).toMatchObject({
        sent: 0,
      });
      expect(
        await sender.sendDue(
          new Date(t0.getTime() + PUSH_CLAIM_TIMEOUT_MS + 1),
        ),
      ).toMatchObject({ sent: 1 });
      expect((await outboxOf(ada.userId))[0]).toMatchObject({
        status: 'SENT',
        attempts: 2,
      });
    });
  });

  describe('milestones and inbox sync', () => {
    it('pushing a milestone makes its inbox item once; reading it on phone A shows read on phone B', async () => {
      const ada = await newUser('Ada');
      const milestone = {
        type: 'milestone',
        op: 'upsert',
        data: { days: 7, seenAt: new Date(Date.now() - MIN).toISOString() },
      };
      await syncPush(ada.phoneA, [milestone]);
      // Re-pushed from both phones: still one.
      await syncPush(ada.phoneA, [milestone]);
      await syncPush(ada.phoneB, [{ ...milestone, data: { days: 7 } }]);

      const items = await inboxOf(ada.userId);
      expect(items).toHaveLength(1);
      const id = milestoneInboxId(ada.userId, 7);
      expect(items[0]).toMatchObject({
        id,
        title: 'New badge: 7-day streak',
        body: 'A whole week with God. Lamb is throwing a party.',
        icon: 'badge',
        href: '/settings/badges',
      });
      // Inbox only: no push for your own badge.
      expect(await outboxOf(ada.userId)).toEqual([]);

      const before = await syncPull(ada.phoneB);
      const pulled = before.changes.find((c) => c.type === 'inboxItem');
      expect(pulled?.data).toEqual({
        id,
        title: 'New badge: 7-day streak',
        body: 'A whole week with God. Lamb is throwing a party.',
        href: '/settings/badges',
        icon: 'badge',
        createdAt: milestone.data.seenAt,
        read: false,
        readAt: null,
        dismissedAt: null,
      });

      const readAt = new Date().toISOString();
      const pushed = await syncPush(ada.phoneA, [
        { type: 'inboxItem', op: 'upsert', data: { id, readAt } },
      ]);
      expect(pushed.rejected).toEqual([]);

      const after = await syncPull(ada.phoneB, before.rev);
      expect(after.changes).toEqual([
        expect.objectContaining({
          type: 'inboxItem',
          data: expect.objectContaining({ id, read: true, readAt }) as unknown,
        }),
      ]);
      const inbox = await getInbox(ada.phoneB).expect(200);
      expect((inbox.body as { data: InboxPage }).data.items).toEqual([
        expect.objectContaining({ id, read: true }),
      ]);
    });
  });

  describe('GET /v1/me/inbox', () => {
    it('pages newest first with a cursor, leaves out dismissed items, and needs auth', async () => {
      const ada = await newUser('Ada');
      const bisi = await newUser('Bisi');
      const circle = await newCircle([
        { userId: ada.userId },
        { userId: bisi.userId },
      ]);
      const t0 = new Date('2026-12-10T08:00:00.000Z');
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        // Two share a time, so the id breaks the tie.
        const at = new Date(t0.getTime() + Math.min(i, 3) * MIN);
        const [o] = await notifyNow(
          'gapCover',
          ada.userId,
          { circleId: circle.id, from: bisi.actor },
          at,
        );
        ids.push(o.inboxItemId!);
      }
      const dismissed = ids[1];
      await syncPush(ada.phoneA, [
        {
          type: 'inboxItem',
          op: 'upsert',
          data: { id: dismissed, dismissedAt: new Date().toISOString() },
        },
      ]);

      const seen: InboxItemView[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query: string = `?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
        const res = await getInbox(ada.phoneA, query).expect(200);
        const page = (res.body as { data: InboxPage }).data;
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items);
        cursor = page.nextCursor;
        pages++;
      } while (cursor && pages < 10);

      expect(pages).toBe(2);
      expect(seen.map((i) => i.id)).not.toContain(dismissed);
      expect(seen).toHaveLength(4);
      const keys = seen.map((i) => `${i.createdAt}|${i.id}`);
      expect(keys).toEqual([...keys].sort().reverse());
      expect(seen[0]).toEqual({
        id: seen[0].id,
        title: 'Bisi stood in the gap for you',
        body: 'Bisi prayed for you today. Your shared streak is safe.',
        href: `/circles/${circle.id}`,
        avatar: { letter: 'B', color: expect.any(String) as string },
        createdAt: new Date(t0.getTime() + 3 * MIN).toISOString(),
        read: false,
      });

      await getInbox(ada.phoneA, '?cursor=not-a-cursor').expect(400);
      await getInbox(ada.phoneA, '?limit=51').expect(400);
      await http().get('/v1/me/inbox').expect(401);
    });

    it('another user’s items are never visible, in the inbox or in a pull, and can’t be marked read', async () => {
      const ada = await newUser('Ada');
      const eve = await newUser('Eve');
      const bisi = await newUser('Bisi');
      const circle = await newCircle(
        [ada, eve, bisi].map((u) => ({ userId: u.userId })),
      );
      const [adas] = await notifyNow('gapCover', ada.userId, {
        circleId: circle.id,
        from: bisi.actor,
      });
      await syncPush(ada.phoneA, [
        { type: 'milestone', op: 'upsert', data: { days: 30 } },
      ]);

      const res = await getInbox(eve.phoneA).expect(200);
      expect((res.body as { data: InboxPage }).data).toEqual({
        items: [],
        nextCursor: null,
      });
      const pulled = await syncPull(eve.phoneA);
      expect(pulled.changes.filter((c) => c.type === 'inboxItem')).toEqual([]);
      const pushed = await syncPush(eve.phoneA, [
        {
          type: 'inboxItem',
          op: 'upsert',
          data: { id: adas.inboxItemId, readAt: new Date().toISOString() },
        },
      ]);
      expect(pushed.rejected).toEqual([
        expect.objectContaining({ reason: 'UNKNOWN_INBOX_ITEM' }),
      ]);
      // Ada still sees hers, unread.
      const own = await getInbox(ada.phoneA).expect(200);
      expect(
        (own.body as { data: InboxPage }).data.items.map((i) => [i.id, i.read]),
      ).toEqual(
        expect.arrayContaining([
          [adas.inboxItemId, false],
          [milestoneInboxId(ada.userId, 30), false],
        ]),
      );
    });
  });
});
