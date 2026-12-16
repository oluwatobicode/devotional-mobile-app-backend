import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import {
  addDays,
  localDateFromDb,
  localDateToDb,
} from '../src/common/utils/dates';
import {
  EngagementSegment,
  Track,
  type Prisma,
} from '../src/generated/prisma/client';
import {
  EngagementJobModule,
  EngagementProcessor,
} from '../src/jobs/engagement.job';
import {
  ENGAGEMENT_JOB,
  ENGAGEMENT_JOB_OPTIONS,
  ENGAGEMENT_SCHEDULER_ID,
} from '../src/jobs/engagement.queue';
import { defaultPreferences } from '../src/modules/auth/new-user';
import { EngagementModule } from '../src/modules/engagement/engagement.module';
import {
  ENGAGEMENT_CLOCK,
  EngagementService,
} from '../src/modules/engagement/engagement.service';
import { PrismaModule } from '../src/prisma/prisma.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkerModule } from '../src/worker.module';

/**
 * Block 5.1: the daily engagement job. The clock is pinned (ENGAGEMENT_CLOCK) at 03:00 WAT on
 * 15 March 2026, when it is still 14 March in Los Angeles. Activity is written straight to the
 * database. The job reads every user in the test database (other files leave theirs), so the
 * checks look at this file's users and compare totals with the user count.
 */

jest.setTimeout(60_000);

const DOMAIN = '@engagement-e2e.test';
const RUN = Date.now().toString(36);
const LAGOS = 'Africa/Lagos';
const LA = 'America/Los_Angeles';
/** 03:00 WAT (02:00 UTC) on 15 March 2026; 19:00 on 14 March in Los Angeles. */
const NOW = new Date('2026-03-15T02:00:00Z');
const TODAY = '2026-03-15';
const LA_TODAY = '2026-03-14';
const LONG_AGO = new Date('2025-06-01T12:00:00Z');

const { BIBLE, PRAYER, SERMONS } = Track;

describe('Engagement job (e2e)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let engagement: EngagementService;
  let pinned = NOW;
  let counter = 0;
  const logs: string[] = [];
  const mine: Record<string, string> = {};
  const emails: string[] = [];

  async function newUser(
    key: string,
    opts: {
      timezone?: string;
      createdAt?: Date;
      prefs?: boolean;
      tracks?: Track[];
    } = {},
  ): Promise<string> {
    const email = `u-${++counter}-${RUN}${DOMAIN}`;
    emails.push(email);
    const user = await prisma.user.create({
      data: {
        email,
        name: key,
        timezone: opts.timezone ?? LAGOS,
        dekWrapped: Buffer.alloc(48),
        createdAt: opts.createdAt ?? LONG_AGO,
        ...(opts.prefs === false
          ? {}
          : {
              preferences: {
                create: {
                  ...defaultPreferences(),
                  ...(opts.tracks ? { tracks: opts.tracks } : {}),
                },
              },
            }),
      },
    });
    mine[key] = user.id;
    return user.id;
  }

  async function tick(
    userId: string,
    days: string[],
    tracks: Track[] = [BIBLE, PRAYER],
  ): Promise<void> {
    const data: Prisma.DayTrackCreateManyInput[] = days.flatMap((d) =>
      tracks.map((track) => ({
        id: randomUUID(),
        userId,
        localDate: localDateToDb(d),
        track,
        doneAt: new Date(`${d}T12:00:00Z`),
      })),
    );
    await prisma.dayTrack.createMany({ data });
  }

  /** `count` days ending on `last`. */
  const run = (last: string, count: number): string[] =>
    Array.from({ length: count }, (_, i) => addDays(last, -i));

  async function rowOf(key: string) {
    const row = await prisma.userEngagement.findUnique({
      where: { userId: mine[key] },
    });
    if (!row) return null;
    return {
      lastActiveOn: row.lastActiveOn ? localDateFromDb(row.lastActiveOn) : null,
      segment: row.segment,
      streak: row.streak,
      activeDays30: row.activeDays30,
      tracksUsed: row.tracksUsed,
    };
  }

  async function myRows() {
    return prisma.userEngagement.findMany({
      where: { userId: { in: Object.values(mine) } },
      orderBy: { userId: 'asc' },
      omit: { updatedAt: true },
    });
  }

  beforeAll(async () => {
    jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((m: unknown) => void logs.push(String(m)));
    moduleRef = await Test.createTestingModule({
      imports: [PrismaModule, EngagementModule],
    })
      .overrideProvider(ENGAGEMENT_CLOCK)
      .useValue(() => pinned)
      .compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    engagement = moduleRef.get(EngagementService);

    // Lagos, full days 10–14 March, and Sermons only today: streak 5 (today isn't full yet).
    const active = await newUser('active');
    await tick(active, run('2026-03-14', 5));
    await tick(active, [TODAY], [SERMONS]);

    // Los Angeles: full on 12–14 March. 14 March is today there.
    const la = await newUser('la', { timezone: LA });
    await tick(la, run(LA_TODAY, 3));

    // Same days in Lagos would be a broken streak: 13 March was two days ago.
    const lagosBroken = await newUser('lagosBroken');
    await tick(lagosBroken, run('2026-03-13', 4));

    const slipping = await newUser('slipping');
    await tick(slipping, [addDays(TODAY, -10)], [PRAYER]);

    const inactive = await newUser('inactive');
    await tick(inactive, [addDays(TODAY, -20)], [BIBLE]);

    const lapsed = await newUser('lapsed');
    await tick(lapsed, run(addDays(TODAY, -45), 10));

    await newUser('never');
    // Joined 2 days ago, nothing done yet.
    await newUser('fresh', { createdAt: new Date('2026-03-13T09:00:00Z') });
    // Joined 3 days ago and active: still NEW.
    const freshActive = await newUser('freshActive', {
      createdAt: new Date('2026-03-12T09:00:00Z'),
    });
    await tick(freshActive, run('2026-03-14', 2));

    // No Preferences row: the sync default plan (Bible + Prayer).
    const noPrefs = await newUser('noPrefs', { prefs: false });
    await tick(noPrefs, run('2026-03-14', 2));

    // Prayer-only plan: Prayer alone makes a full day.
    const prayerOnly = await newUser('prayerOnly', { tracks: [PRAYER] });
    await tick(prayerOnly, run('2026-03-14', 3), [PRAYER]);

    // A 100-day streak: longer than the loaded window, so the whole history is read.
    const long = await newUser('long');
    await tick(long, run('2026-03-14', 100));

    // A grace day on 1 March (across the month edge) inside a streak.
    const grace = await newUser('grace');
    await tick(grace, [...run('2026-03-14', 13), '2026-02-28', '2026-02-27']);
    await prisma.graceDay.create({
      data: {
        id: randomUUID(),
        userId: grace,
        localDate: localDateToDb('2026-03-01'),
      },
    });

    await newUser('deleted');
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await moduleRef.close();
    jest.restoreAllMocks();
  });

  it('fills one row per user with the expected values', async () => {
    const result = await engagement.run();
    const users = await prisma.user.count();
    expect(result.users).toBe(users);
    expect(result.skipped).toBe(0);
    expect(result.fullHistory).toBeGreaterThanOrEqual(1);
    expect(Object.values(result.segments).reduce((a, b) => a + b, 0)).toBe(
      users,
    );

    expect(await rowOf('active')).toEqual({
      lastActiveOn: TODAY,
      segment: EngagementSegment.ACTIVE,
      streak: 5,
      activeDays30: 6,
      tracksUsed: [BIBLE, PRAYER, SERMONS],
    });
    expect(await rowOf('la')).toEqual({
      lastActiveOn: LA_TODAY,
      segment: EngagementSegment.ACTIVE,
      streak: 3,
      activeDays30: 3,
      tracksUsed: [BIBLE, PRAYER],
    });
    expect(await rowOf('lagosBroken')).toMatchObject({
      segment: EngagementSegment.ACTIVE,
      streak: 0,
      activeDays30: 4,
    });
    expect(await rowOf('slipping')).toEqual({
      lastActiveOn: '2026-03-05',
      segment: EngagementSegment.SLIPPING,
      streak: 0,
      activeDays30: 1,
      tracksUsed: [PRAYER],
    });
    expect(await rowOf('inactive')).toMatchObject({
      lastActiveOn: '2026-02-23',
      segment: EngagementSegment.INACTIVE,
      tracksUsed: [BIBLE],
    });
    expect(await rowOf('lapsed')).toEqual({
      lastActiveOn: '2026-01-29',
      segment: EngagementSegment.LAPSED,
      streak: 0,
      activeDays30: 0,
      tracksUsed: [],
    });
    expect(await rowOf('never')).toEqual({
      lastActiveOn: null,
      segment: EngagementSegment.LAPSED,
      streak: 0,
      activeDays30: 0,
      tracksUsed: [],
    });
    expect(await rowOf('fresh')).toEqual({
      lastActiveOn: null,
      segment: EngagementSegment.NEW,
      streak: 0,
      activeDays30: 0,
      tracksUsed: [],
    });
    expect(await rowOf('freshActive')).toMatchObject({
      segment: EngagementSegment.NEW,
      streak: 2,
    });
    expect(await rowOf('noPrefs')).toMatchObject({ streak: 2 });
    expect(await rowOf('prayerOnly')).toMatchObject({
      streak: 3,
      tracksUsed: [PRAYER],
    });
    expect(await rowOf('long')).toMatchObject({
      streak: 100,
      activeDays30: 29, // 30 days ending today; today isn't ticked
      segment: EngagementSegment.ACTIVE,
    });
    expect(await rowOf('grace')).toMatchObject({
      streak: 16,
      activeDays30: 15,
    });
  });

  it('running twice gives the same rows; updatedAt is the run time', async () => {
    await engagement.run();
    const first = await myRows();
    await engagement.run();
    expect(await myRows()).toEqual(first);
    const row = await prisma.userEngagement.findUniqueOrThrow({
      where: { userId: mine.active },
    });
    expect(row.updatedAt.getTime()).toBeGreaterThan(0);
  });

  it('pages across batches with the same result', async () => {
    const before = await myRows();
    engagement.pageSize = 3;
    try {
      const result = await engagement.run();
      const users = await prisma.user.count();
      expect(result.batches).toBeGreaterThanOrEqual(Math.ceil(users / 3));
      expect(result.users).toBe(users);
      expect(await myRows()).toEqual(before);
    } finally {
      engagement.pageSize = 1000;
    }
  });

  it('a later day moves people along', async () => {
    pinned = new Date('2026-03-28T02:00:00Z'); // 13 days on
    try {
      await engagement.run();
      expect(await rowOf('active')).toMatchObject({
        segment: EngagementSegment.SLIPPING,
        streak: 0,
      });
      expect(await rowOf('fresh')).toMatchObject({
        segment: EngagementSegment.LAPSED,
      });
      expect(await rowOf('slipping')).toMatchObject({
        segment: EngagementSegment.INACTIVE,
      });
    } finally {
      pinned = NOW;
      await engagement.run();
    }
  });

  it('a deleted user loses the row (cascade); one deleted mid-run is skipped', async () => {
    expect(await rowOf('deleted')).not.toBeNull();
    await prisma.user.delete({ where: { id: mine.deleted } });
    expect(
      await prisma.userEngagement.count({ where: { userId: mine.deleted } }),
    ).toBe(0);
    await engagement.run();
    expect(
      await prisma.userEngagement.count({ where: { userId: mine.deleted } }),
    ).toBe(0);
    delete mine.deleted;

    // Deleted after their batch was read and computed, before it was written.
    const gone = await newUser('goneMidRun');
    type ComputeBatch = (...args: unknown[]) => Promise<unknown>;
    const target = engagement as unknown as { computeBatch: ComputeBatch };
    const original = target.computeBatch;
    const spy = jest
      .spyOn(target, 'computeBatch')
      .mockImplementation(async (...args: unknown[]): Promise<unknown> => {
        const rows: unknown = await Reflect.apply(original, engagement, args);
        const users = args[0] as { id: string }[];
        if (users.some((u) => u.id === gone)) {
          await prisma.user.deleteMany({ where: { id: gone } });
        }
        return rows;
      });
    try {
      const result = await engagement.run();
      expect(result.skipped).toBe(1);
      expect(result.users).toBe(await prisma.user.count());
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.userEngagement.count({ where: { userId: gone } })).toBe(
      0,
    );
    delete mine.goneMidRun;
  });

  it('segment counts for other blocks: users without a row count as NEW', async () => {
    await engagement.run();
    const before = await engagement.segmentCounts();
    expect(before.total).toBe(await prisma.user.count());
    expect(before.computedAt).toEqual(NOW);

    await newUser('afterRun', { createdAt: new Date() });
    const after = await engagement.segmentCounts();
    expect(after.counts.NEW).toBe(before.counts.NEW + 1);
    expect(after.total).toBe(before.total + 1);
  });

  it('logs counts only, never ids or emails', () => {
    const text = logs.join('\n');
    expect(text).toContain('Engagement computed');
    for (const id of Object.values(mine)) expect(text).not.toContain(id);
    for (const email of emails) expect(text).not.toContain(email);
  });

  describe('worker registration', () => {
    it('WorkerModule loads the engagement job', () => {
      const imports = Reflect.getMetadata('imports', WorkerModule) as unknown[];
      expect(imports).toContain(EngagementJobModule);
    });

    it('schedules one daily job at 03:00 Lagos time under a fixed id', async () => {
      const upsertJobScheduler = jest.fn().mockResolvedValue(undefined);
      const processor = new EngagementProcessor(
        { upsertJobScheduler } as unknown as Queue,
        engagement,
      );
      await processor.onApplicationBootstrap();
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        ENGAGEMENT_SCHEDULER_ID,
        { pattern: '0 3 * * *', tz: 'Africa/Lagos' },
        { name: ENGAGEMENT_JOB.DAILY, opts: ENGAGEMENT_JOB_OPTIONS },
      );
    });

    it('the processor runs the service for any job name', async () => {
      const spy = jest.spyOn(engagement, 'run');
      const processor = new EngagementProcessor(
        { upsertJobScheduler: jest.fn() } as unknown as Queue,
        engagement,
      );
      await processor.process({ name: ENGAGEMENT_JOB.RUN_NOW } as never);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });
  });
});
