import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDays, localDateToDb, weekStart } from '../src/common/utils/dates';
import { CircleRole, Platform, Track } from '../src/generated/prisma/client';
import { defaultPreferences } from '../src/modules/auth/new-user';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { CircleEveningModule } from '../src/modules/circles/evening/circle-evening.module';
import {
  CircleEveningService,
  EVENING_CLOCK,
  eveningClaimKey,
} from '../src/modules/circles/evening/circle-evening.service';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import { PushSenderService } from '../src/modules/notifications/push-sender.service';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisModule } from '../src/redis/redis.module';
import { RedisService } from '../src/redis/redis.service';

/**
 * Block 4.9: the circle evening summary. The job's clock is pinned (EVENING_CLOCK); ticks,
 * covers and switches are written straight to the database. Pinned times are in the past, so
 * the push sender (real clock) finds the rows due.
 */

jest.setTimeout(60_000);

const DOMAIN = '@circle-evening-e2e.test';
const RUN = Date.now().toString(36);
const CHALLENGES_FILE = JSON.parse(
  readFileSync(join(__dirname, '../prisma/data/challenges.json'), 'utf8'),
) as unknown;

const LAGOS = 'Africa/Lagos';
const LA = 'America/Los_Angeles';

/** 23:01 in Lagos (UTC+1) on 10 November; 14:01 in Los Angeles. */
const LAGOS_EVENING = new Date('2026-11-10T22:01:00Z');
const DAY = '2026-11-10';
const NEXT_DAY = '2026-11-11';
/** 23:01 in Los Angeles (UTC−8) on 10 November; 08:01 on the 11th in Lagos. */
const LA_EVENING = new Date('2026-11-11T07:01:00Z');
const BODY = (circle: string) =>
  `${circle} · There’s still time before midnight.`;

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

type TestUser = { id: string; name: string };

describe('Circle evening job (e2e)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let redis: RedisService;
  let evening: CircleEveningService;
  let sender: PushSenderService;
  const fake = new FakePushProvider();
  let pinned = LAGOS_EVENING;
  let counter = 0;
  const logs: string[] = [];

  async function newUser(
    name: string,
    opts: { timezone?: string; circles?: boolean; device?: boolean } = {},
  ): Promise<TestUser> {
    const n = ++counter;
    const user = await prisma.user.create({
      data: {
        email: `u-${n}-${RUN}${DOMAIN}`,
        name,
        timezone: opts.timezone ?? LAGOS,
        dekWrapped: Buffer.alloc(48),
        preferences: {
          create: {
            ...defaultPreferences(),
            notifyCircles: opts.circles ?? true,
          },
        },
      },
    });
    if (opts.device ?? true) {
      await prisma.pushToken.create({
        data: {
          userId: user.id,
          token: `ExponentPushToken[${RUN}-${n}]`,
          platform: Platform.IOS,
        },
      });
    }
    return { id: user.id, name };
  }

  /** A circle with these members (all doers with the evening switch on unless told). */
  async function newCircle(
    members: {
      user: TestUser;
      role?: CircleRole;
      evening?: boolean;
    }[],
    opts: { challenge?: string | null; name?: string; startedOn?: string } = {},
  ): Promise<string> {
    const challengeId =
      opts.challenge === undefined ? 'prayer-21' : opts.challenge;
    const circle = await prisma.circle.create({
      data: {
        name: opts.name ?? `Evening circle ${RUN}`,
        type: 'GROUP',
        maxMembers: 12,
        challengeId,
        challengeStartOn: challengeId
          ? localDateToDb(opts.startedOn ?? '2026-11-01')
          : null,
        challengeMinutes: challengeId === 'prayer-21' ? 30 : null,
      },
    });
    await prisma.circleMember.createMany({
      data: members.map((m, i) => ({
        circleId: circle.id,
        userId: m.user.id,
        role: m.role ?? CircleRole.DOER,
        badge: i === 0 ? ('OWNER' as const) : null,
        joinedAt: new Date(`2026-01-0${(i % 9) + 1}T00:00:00Z`),
        notifyEvening: m.evening ?? true,
      })),
    });
    return circle.id;
  }

  const tick = (u: TestUser, day: string, track: Track = Track.PRAYER) =>
    prisma.dayTrack.create({
      data: {
        id: randomUUID(),
        userId: u.id,
        localDate: localDateToDb(day),
        track,
        doneAt: new Date(`${day}T12:00:00Z`),
      },
    });

  async function cover(
    circleId: string,
    by: TestUser,
    forUser: TestUser,
    day: string,
  ) {
    const session = await prisma.prayerSession.create({
      data: {
        id: randomUUID(),
        userId: by.id,
        localDate: localDateToDb(day),
        minutes: 10,
        pointCount: 0,
        startedAt: new Date(`${day}T11:00:00Z`),
        finishedAt: new Date(`${day}T12:00:00Z`),
      },
    });
    await prisma.gapCover.create({
      data: {
        circleId,
        byUserId: by.id,
        forUserId: forUser.id,
        forLocalDate: localDateToDb(day),
        weekStart: localDateToDb(weekStart(day)),
        sessionId: session.id,
      },
    });
  }

  /** The evening outbox rows of these people. */
  const rowsOf = (...users: TestUser[]) =>
    prisma.pushOutbox.findMany({
      where: { kind: 'circleEvening', userId: { in: users.map((u) => u.id) } },
      orderBy: { createdAt: 'asc' },
    });

  const run = (at: Date = pinned) => {
    pinned = at;
    return evening.run();
  };

  beforeAll(async () => {
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: unknown) => void logs.push(String(m)));
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((m: unknown) => void logs.push(String(m)));
    moduleRef = await Test.createTestingModule({
      imports: [
        PrismaModule,
        RedisModule,
        CircleEveningModule,
        PushSenderModule,
      ],
    })
      .overrideProvider(EVENING_CLOCK)
      .useValue(() => pinned)
      .overrideProvider(PushProvider)
      .useValue(fake)
      .compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    redis = moduleRef.get(RedisService);
    evening = moduleRef.get(CircleEveningService);
    sender = moduleRef.get(PushSenderService);
    await seedChallenges(prisma, CHALLENGES_FILE);
  });

  beforeEach(async () => {
    pinned = LAGOS_EVENING;
    fake.sent = [];
    await prisma.circle.deleteMany({ where: { name: { contains: RUN } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await redis.client.flushdb();
    evening.pageSize = 500;
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.circle.deleteMany({ where: { name: { contains: RUN } } });
      await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    }
    jest.restoreAllMocks();
    await moduleRef?.close();
  });

  it('writes to each member at 23:xx on their own clock: Lagos first, Los Angeles later', async () => {
    const ada = await newUser('Ada');
    const bisi = await newUser('Bisi');
    const lena = await newUser('Lena', { timezone: LA });
    const circleId = await newCircle([
      { user: ada },
      { user: bisi },
      { user: lena },
    ]);
    await tick(bisi, DAY);
    await tick(bisi, NEXT_DAY);

    const first = await run(LAGOS_EVENING);
    expect(first.queued).toBe(1);
    const lagosRows = await rowsOf(ada, bisi, lena);
    expect(lagosRows.map((r) => r.userId)).toEqual([ada.id]);
    expect(lagosRows[0].payload).toEqual({
      title: '1 of 3 done, your turn',
      body: BODY(`Evening circle ${RUN}`),
      data: { url: `/circles/${circleId}` },
    });
    expect(lagosRows[0]).toMatchObject({
      circleId,
      channelId: 'circles',
      batchKey: `evening:${circleId}:${DAY}`,
      inboxItemId: null,
      status: 'PENDING',
    });

    // Los Angeles' 23:00 on the 10th is 08:00 on the 11th in Lagos: each member's own today
    // counts (Bisi has done the 11th, Ada hasn't).
    await run(LA_EVENING);
    expect((await rowsOf(lena)).map((r) => r.payload)).toEqual([
      {
        title: '1 of 3 done, your turn',
        body: BODY(`Evening circle ${RUN}`),
        data: { url: `/circles/${circleId}` },
      },
    ]);
    expect(await rowsOf(ada, bisi)).toHaveLength(1); // nothing new for Lagos

    // 20:00 (or any hour but 23) where they are: nothing.
    await prisma.pushOutbox.deleteMany({
      where: { userId: { in: [ada.id, lena.id] } },
    });
    await redis.client.flushdb();
    await run(new Date('2026-11-10T19:01:00Z'));
    await run(new Date('2026-11-10T11:01:00Z'));
    expect(await rowsOf(ada, bisi, lena)).toHaveLength(0);
  });

  it('the push goes out through the sender with the app’s payload, and no inbox item', async () => {
    const ada = await newUser('Ada');
    const done = await newUser('Done', { device: false });
    const circleId = await newCircle([{ user: ada }, { user: done }]);
    await tick(done, DAY);
    await run();
    expect(await prisma.inboxItem.count({ where: { userId: ada.id } })).toBe(0);

    await sender.sendDue();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toEqual({
      to: expect.stringMatching(/^ExponentPushToken\[/) as unknown,
      title: '1 of 2 done, your turn',
      body: BODY(`Evening circle ${RUN}`),
      channelId: 'circles',
      data: { url: `/circles/${circleId}` },
    });
    const [row] = await rowsOf(ada);
    expect(row.status).toBe('SENT');
  });

  it('nothing when the circle’s evening switch or Circle activity is off, or there is no device', async () => {
    const off = await newUser('Off');
    const quiet = await newUser('Quiet', { circles: false });
    const noPhone = await newUser('NoPhone', { device: false });
    const on = await newUser('On');
    const done = await newUser('Done');
    await newCircle([
      { user: off, evening: false },
      { user: quiet },
      { user: noPhone },
      { user: on },
      { user: done },
    ]);
    await tick(done, DAY);
    await run();
    const rows = await rowsOf(off, quiet, noPhone, on, done);
    expect(rows.map((r) => r.userId)).toEqual([on.id]);
    expect(rows[0].payload).toMatchObject({ title: '1 of 5 done, your turn' });

    // Switched off after the row was queued: the sender skips it (4.3, checked at send time).
    await prisma.circleMember.updateMany({
      where: { userId: on.id },
      data: { notifyEvening: false },
    });
    await sender.sendDue();
    expect(fake.sent).toHaveLength(0);
    expect((await rowsOf(on))[0]).toMatchObject({
      status: 'SKIPPED',
      error: 'CIRCLE_SWITCHED_OFF',
    });
  });

  it('nothing for members done or covered today, nor for supporters', async () => {
    const done = await newUser('Done');
    const covered = await newUser('Covered');
    const coverer = await newUser('Coverer');
    const supporter = await newUser('Sup');
    const waiting = await newUser('Waiting');
    const circleId = await newCircle([
      { user: done },
      { user: covered },
      { user: coverer, evening: false },
      { user: supporter, role: CircleRole.SUPPORTER },
      { user: waiting },
    ]);
    await tick(done, DAY);
    await cover(circleId, coverer, covered, DAY);
    // Done yesterday doesn't count for today.
    await tick(waiting, addDays(DAY, -1));

    const result = await run();
    expect(result.done).toBe(2);
    const rows = await rowsOf(done, covered, coverer, supporter, waiting);
    expect(rows.map((r) => r.userId)).toEqual([waiting.id]);
    // Supporters aren't counted: 2 of the 4 doers are done (one by a cover).
    expect(rows[0].payload).toMatchObject({ title: '2 of 4 done, your turn' });
  });

  it('nobody done yet (0 of N): nobody in that circle gets it', async () => {
    const ada = await newUser('Ada');
    const bisi = await newUser('Bisi');
    const sup = await newUser('Sup');
    await newCircle([
      { user: ada },
      { user: bisi },
      { user: sup, role: CircleRole.SUPPORTER },
    ]);
    // A supporter's prayer isn't on the count, and yesterday doesn't count.
    await tick(sup, DAY);
    await tick(ada, addDays(DAY, -1));

    const result = await run();
    expect(result).toMatchObject({ queued: 0, nobodyDone: 2 });
    expect(await rowsOf(ada, bisi, sup)).toHaveLength(0);

    // Once someone is done, the others get it that same hour (nothing was claimed).
    await tick(bisi, DAY);
    await run(new Date('2026-11-10T22:40:00Z'));
    const rows = await rowsOf(ada, bisi, sup);
    expect(rows.map((r) => r.userId)).toEqual([ada.id]);
    expect(rows[0].payload).toMatchObject({ title: '1 of 2 done, your turn' });
  });

  describe('a finished challenge stops it', () => {
    it('sends on the last day, not the day after (prayer-21: start + 20)', async () => {
      const ada = await newUser('Ada');
      const done = await newUser('Done');
      // Started 21 October: day 21 is 10 November.
      const lastDay = await newCircle([{ user: ada }, { user: done }], {
        name: `Last day ${RUN}`,
        startedOn: '2026-10-21',
      });
      // Started 20 October: day 21 was 9 November.
      const over = await newCircle([{ user: ada }, { user: done }], {
        name: `Over ${RUN}`,
        startedOn: '2026-10-20',
      });
      await tick(done, DAY);

      const result = await run();
      expect(result.challengeOver).toBe(1);
      const rows = await rowsOf(ada);
      expect(rows.map((r) => r.circleId)).toEqual([lastDay]);
      expect(rows.some((r) => r.circleId === over)).toBe(false);
    });

    it('uses each member’s own calendar: Los Angeles still has the last day when Lagos is past it', async () => {
      const lena = await newUser('Lena', { timezone: LA });
      const mo = await newUser('Mo', { timezone: LA });
      const ada = await newUser('Ada');
      // gospels-30 from 12 October: day 30 is 10 November.
      const circleId = await newCircle(
        [{ user: lena }, { user: mo }, { user: ada }],
        { challenge: 'gospels-30', startedOn: '2026-10-12' },
      );
      await tick(mo, DAY, Track.BIBLE);
      await tick(ada, NEXT_DAY, Track.BIBLE);

      // 23:01 on the 10th in Los Angeles (day 30); Lagos is already on the 11th.
      await run(LA_EVENING);
      const rows = await rowsOf(lena, mo, ada);
      expect(rows.map((r) => r.userId)).toEqual([lena.id]);
      expect(rows[0]).toMatchObject({
        circleId,
        batchKey: `evening:${circleId}:${DAY}`,
      });
      expect(rows[0].payload).toMatchObject({
        title: '2 of 3 done, your turn',
      });

      // The next evening in Los Angeles (the 11th, day 31): nothing.
      await run(new Date('2026-11-12T07:01:00Z'));
      expect(await rowsOf(lena, mo, ada)).toHaveLength(1);
    });

    it('a circle with no challenge has no last day and keeps sending', async () => {
      const ada = await newUser('Ada');
      const done = await newUser('Done');
      await newCircle([{ user: ada }, { user: done }], { challenge: null });
      await tick(done, '2027-06-01');
      await run(new Date('2027-06-01T22:01:00Z'));
      expect(await rowsOf(ada)).toHaveLength(1);
    });
  });

  it('runs twice, retries or overlaps: one push per member, circle and day', async () => {
    const ada = await newUser('Ada');
    const bisi = await newUser('Bisi');
    const carol = await newUser('Carol');
    const circleId = await newCircle([
      { user: ada },
      { user: bisi },
      { user: carol },
    ]);
    await tick(carol, DAY);

    await run();
    const again = await run(new Date('2026-11-10T22:40:00Z'));
    expect(again).toMatchObject({ queued: 0, alreadySent: 2 });
    await Promise.all([run(), run(), evening.run()]);
    expect(await rowsOf(ada, bisi)).toHaveLength(2);
    expect(
      await redis.client.exists(eveningClaimKey(circleId, ada.id, DAY)),
    ).toBe(1);

    // Even after the first was sent.
    await sender.sendDue();
    await run();
    expect(await rowsOf(ada, bisi)).toHaveLength(2);

    // The next evening is a new day.
    await tick(carol, NEXT_DAY);
    await run(new Date('2026-11-11T22:01:00Z'));
    expect(await rowsOf(ada, bisi)).toHaveLength(4);
  });

  it('overlapping runs never queue one member twice', async () => {
    const users = await Promise.all(
      Array.from({ length: 6 }, (_, i) => newUser(`M${i}`)),
    );
    await newCircle(users.map((user) => ({ user })));
    await newCircle(
      users.slice(0, 3).map((user) => ({ user })),
      { name: `Second ${RUN}` },
    );
    await tick(users[0], DAY); // done in both circles
    await Promise.all([evening.run(), evening.run(), evening.run()]);
    const rows = await rowsOf(...users);
    expect(rows).toHaveLength(7); // 5 in the first circle, 2 in the second
    const keys = rows.map((r) => `${r.userId}:${r.circleId}`);
    expect(new Set(keys).size).toBe(7);
  });

  it('a member in several circles gets one push per circle, each with its own count', async () => {
    const ada = await newUser('Ada');
    const bisi = await newUser('Bisi');
    const tobi = await newUser('Tobi');
    const family = await newCircle([{ user: ada }, { user: bisi }], {
      name: `Family ${RUN}`,
    });
    const cell = await newCircle([{ user: ada }, { user: tobi }], {
      name: `Cell ${RUN}`,
      challenge: 'gospels-30',
    });
    const muted = await newCircle(
      [{ user: ada, evening: false }, { user: bisi }],
      { name: `Muted ${RUN}` },
    );
    await tick(bisi, DAY); // prayer: counts in Family (and Muted), not in the reading Cell
    await tick(tobi, DAY, Track.BIBLE);

    await run();
    const mine = await rowsOf(ada);
    expect(
      mine
        .map((r) => [r.circleId, (r.payload as { body: string }).body])
        .sort(),
    ).toEqual(
      [
        [family, BODY(`Family ${RUN}`)],
        [cell, BODY(`Cell ${RUN}`)],
      ].sort(),
    );
    for (const row of mine) {
      expect(row.payload).toMatchObject({ title: '1 of 2 done, your turn' });
    }
    expect(mine.some((r) => r.circleId === muted)).toBe(false);
    expect(await rowsOf(bisi, tobi)).toHaveLength(0);
  });

  it('a circle with no challenge counts Prayer, as its board does', async () => {
    const readOnly = await newUser('Reader');
    const prayed = await newUser('Prayed');
    await newCircle([{ user: readOnly }, { user: prayed }], {
      challenge: null,
    });
    await tick(readOnly, DAY, Track.BIBLE);
    await tick(prayed, DAY, Track.PRAYER);

    await run();
    const rows = await rowsOf(readOnly, prayed);
    expect(rows.map((r) => r.userId)).toEqual([readOnly.id]);
    expect(rows[0].payload).toMatchObject({ title: '1 of 2 done, your turn' });
  });

  it('left members and closed circles get nothing', async () => {
    const left = await newUser('Left');
    const closed = await newUser('Closed');
    const closedMate = await newUser('ClosedMate');
    const stay = await newUser('Stay');
    const mate = await newUser('Mate');
    const circleId = await newCircle([
      { user: stay },
      { user: left },
      { user: mate },
    ]);
    await prisma.circleMember.updateMany({
      where: { circleId, userId: left.id },
      data: { leftAt: new Date('2026-11-01T00:00:00Z') },
    });
    const gone = await newCircle([{ user: closed }, { user: closedMate }], {
      name: `Closed ${RUN}`,
    });
    await prisma.circle.update({
      where: { id: gone },
      data: { deletedAt: new Date('2026-11-01T00:00:00Z') },
    });
    await tick(mate, DAY);
    await tick(closedMate, DAY);
    await run();
    const rows = await rowsOf(left, closed, stay);
    expect(rows.map((r) => r.userId)).toEqual([stay.id]);
    expect(rows[0].payload).toMatchObject({ title: '1 of 2 done, your turn' });
  });

  it('a failed circle is released, the run fails, and the retry sends it once', async () => {
    const ada = await newUser('Ada');
    const done = await newUser('Done');
    const circleId = await newCircle([{ user: ada }, { user: done }]);
    await tick(done, DAY);
    const notifications = moduleRef.get(NotificationsService);
    const spy = jest
      .spyOn(notifications, 'notify')
      .mockRejectedValueOnce(new Error('database went away'));

    await expect(run()).rejects.toThrow('database went away');
    expect(await rowsOf(ada)).toHaveLength(0);
    expect(
      await redis.client.exists(eveningClaimKey(circleId, ada.id, DAY)),
    ).toBe(0);

    await run();
    await run();
    expect(await rowsOf(ada)).toHaveLength(1);
    spy.mockRestore();
  });

  it('pages through more members than one page, and no private text is anywhere', async () => {
    const people = await Promise.all(
      Array.from({ length: 12 }, (_, i) => newUser(`P${i}`)),
    );
    // The push carries the circle's name and the counts only: no member's name or words.
    await newCircle(people.map((user) => ({ user })));
    await tick(people[0], DAY);
    logs.length = 0;
    evening.pageSize = 5;

    await run();
    const rows = await rowsOf(...people);
    expect(rows).toHaveLength(11);
    for (const row of rows) {
      const text = JSON.stringify(row.payload) + JSON.stringify(row.params);
      expect(text).toContain('1 of 12 done, your turn');
      for (const p of people) expect(text).not.toContain(p.name + '"');
      expect(Object.keys(row.payload as object).sort()).toEqual([
        'body',
        'data',
        'title',
      ]);
    }
    // Logs are counts only.
    const joined = logs.join('\n');
    expect(joined).toMatch(
      /Circle evening: \d+ zones, \d+ members, \d+ queued/,
    );
    for (const p of people) expect(joined).not.toContain(p.id);
  });
});
