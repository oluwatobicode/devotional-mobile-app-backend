import { Logger, type INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import type { Queue } from 'bullmq';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import {
  addDays,
  localDateFromDb,
  localDateToDb,
} from '../src/common/utils/dates';
import { hashPassword } from '../src/common/utils/password';
import {
  Platform,
  type QuietTime,
  Track,
  VerseStatus,
} from '../src/generated/prisma/client';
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
import { classifyThemes } from '../src/modules/word-of-the-day/theme-classifier';
import {
  WORD_CLOCK,
  type WordOfTheDayService,
} from '../src/modules/word-of-the-day/word-of-the-day.service';
import { WordMorningModule } from '../src/modules/word-of-the-day/word-of-the-day.module';
import { WordMorningService } from '../src/modules/word-of-the-day/word-morning.service';
import {
  WordOfTheDayJobModule,
  WordOfTheDayProcessor,
} from '../src/jobs/word-of-the-day.job';
import {
  WORD_OF_THE_DAY_JOB,
  WORD_OF_THE_DAY_JOB_OPTIONS,
  WORD_OF_THE_DAY_SCHEDULER_ID,
} from '../src/jobs/word-of-the-day.queue';
import { WorkerModule } from '../src/worker.module';
import { PrismaService } from '../src/prisma/prisma.service';
import type { WordOfTheDayView } from '../src/types/word-of-the-day.types';

// Block 6.3: personal word of the day; clocks pinned to June 2026

jest.setTimeout(60_000);

const DOMAIN = '@word-of-the-day-e2e.test';
const PASSWORD = 'quiet morning bread 7';
const RUN = Date.now().toString(36);

const LAGOS = 'Africa/Lagos';
const LA = 'America/Los_Angeles';
const KOLKATA = 'Asia/Kolkata';
const KATHMANDU = 'Asia/Kathmandu';
const TOKYO = 'Asia/Tokyo';

const DAY = '2026-06-16';
// 11:00 in Lagos, 03:00 in Los Angeles, both on 16 June
const API_NOW = new Date('2026-06-16T10:00:00Z');
// 02:01 in Lagos on the 16th
const LAGOS_2AM = new Date('2026-06-16T01:01:00Z');
// 02:01 in Los Angeles (PDT) on the 16th
const LA_2AM = new Date('2026-06-16T09:01:00Z');
// 02:31 in Kolkata and 02:46 in Kathmandu on the 16th
const INDIA_2AM = new Date('2026-06-15T21:01:00Z');

// the library this test owns; a DRAFT verse fits best but must never be picked
// prettier-ignore
const VERSES = [
  { id: 'PHP.4.19', book: 'PHP', chapter: 4, verse: 19, themes: ['provision'] },
  { id: 'MAT.6.33', book: 'MAT', chapter: 6, verse: 33, themes: ['provision', 'purpose'] },
  { id: 'PSA.46.1', book: 'PSA', chapter: 46, verse: 1, themes: ['strength', 'protection'] },
  { id: 'ISA.41.10', book: 'ISA', chapter: 41, verse: 10, themes: ['anxiety', 'courage'] },
  { id: 'LAM.3.22-23', book: 'LAM', chapter: 3, verse: 22, verseEnd: 23, themes: ['restoration', 'hope'] },
  { id: 'PSA.30.5', book: 'PSA', chapter: 30, verse: 5, themes: ['joy', 'grief'] },
  { id: 'JHN.14.27', book: 'JHN', chapter: 14, verse: 27, themes: ['peace'] },
  { id: 'PRO.3.5-6', book: 'PRO', chapter: 3, verse: 5, verseEnd: 6, themes: ['guidance', 'wisdom'] },
  { id: 'HEB.11.1', book: 'HEB', chapter: 11, verse: 1, themes: ['faith'] },
  { id: 'ROM.8.28', book: 'ROM', chapter: 8, verse: 28, themes: ['purpose'] },
  { id: 'COL.3.23', book: 'COL', chapter: 3, verse: 23, themes: ['work'] },
  { id: 'JAS.1.5', book: 'JAS', chapter: 1, verse: 5, themes: ['wisdom'] },
];
const DRAFT = {
  id: 'DEU.8.18',
  book: 'DEU',
  chapter: 8,
  verse: 18,
  themes: ['provision', 'work'],
};
const ALL_IDS = [...VERSES.map((v) => v.id), DRAFT.id];
const textOf = (id: string) => `Verse text of ${id} for ${RUN}.`;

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

interface TestUser {
  id: string;
  email: string;
  token: string;
  pushToken: string | null;
}

describe('Personal word of the day (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let morning: WordMorningService;
  let sender: PushSenderService;
  const fake = new FakePushProvider();
  let pinned = API_NOW;
  let counter = 0;
  const logs: string[] = [];
  // approved verses from other files, set aside while this file runs
  let setAside: string[] = [];

  const http = () => request(app.getHttpServer());
  const bearer = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);
  const getWord = (u: TestUser, date?: string) =>
    bearer(
      http().get(`/v1/me/word-of-the-day${date ? `?date=${date}` : ''}`),
      u.token,
    );
  const dataOf = (res: request.Response) =>
    (res.body as { data: WordOfTheDayView }).data;
  const codeOf = (res: request.Response) =>
    (res.body as { error: { code: string } }).error.code;
  const feedback = (u: TestUser, body: object) =>
    bearer(http().post('/v1/me/word-of-the-day/feedback'), u.token).send(body);

  async function newUser(
    opts: {
      timezone?: string;
      activeDays?: number;
      optIn?: boolean;
      device?: boolean;
      reminders?: boolean;
      quietTime?: QuietTime;
      prayers?: string[];
      today?: string;
    } = {},
  ): Promise<TestUser> {
    const n = ++counter;
    const crypto = app.get(CryptoService);
    const email = `u-${n}-${RUN}${DOMAIN}`;
    const user = await prisma.user.create({
      data: newUserData(crypto, {
        email,
        name: `Tester ${n}`,
        passwordHash: await hashPassword(PASSWORD),
        timezone: opts.timezone ?? LAGOS,
      }),
    });
    await prisma.preferences.update({
      where: { userId: user.id },
      data: {
        personalWordOptIn: opts.optIn ?? true,
        notifyDailyReminder: opts.reminders ?? true,
        quietTime: opts.quietTime ?? 'MORNING',
        // no onboarding baseline, so the prayers decide the pick
        tracks: [],
      },
    });
    const today = opts.today ?? DAY;
    for (let i = 1; i <= (opts.activeDays ?? 3); i++) {
      await prisma.dayTrack.create({
        data: {
          id: randomUUID(),
          userId: user.id,
          localDate: localDateToDb(addDays(today, -i)),
          track: Track.PRAYER,
          doneAt: new Date(`${addDays(today, -i)}T12:00:00Z`),
        },
      });
    }
    for (const [i, text] of (opts.prayers ?? []).entries()) {
      const at = new Date(API_NOW.getTime() - (i + 1) * 3_600_000);
      await prisma.prayerPoint.create({
        data: {
          id: randomUUID(),
          userId: user.id,
          textEnc: await crypto.encryptFor(user.id, text, 'prayerPoint.text'),
          themes: classifyThemes(text),
          createdAt: at,
          updatedAt: at,
        },
      });
    }
    let pushToken: string | null = null;
    if (opts.device ?? true) {
      pushToken = `ExponentPushToken[${RUN}-${n}]`;
      await prisma.pushToken.create({
        data: { userId: user.id, token: pushToken, platform: Platform.IOS },
      });
    }
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { id: user.id, email, token: session.accessToken, pushToken };
  }

  const wordRow = (u: TestUser, day = DAY) =>
    prisma.wordOfTheDay.findUnique({
      where: {
        userId_localDate: { userId: u.id, localDate: localDateToDb(day) },
      },
    });
  const pushRows = (...users: TestUser[]) =>
    prisma.pushOutbox.findMany({
      where: { kind: 'wordOfTheDay', userId: { in: users.map((u) => u.id) } },
      orderBy: { createdAt: 'asc' },
    });
  const run = (at: Date) => {
    pinned = at;
    return morning.run();
  };

  async function cleanUp() {
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    // other files' users may have been given one of these verses by the job
    await prisma.wordOfTheDay.deleteMany({
      where: { verseId: { in: ALL_IDS } },
    });
    await prisma.verseFeedback.deleteMany({
      where: { verseId: { in: ALL_IDS } },
    });
    await prisma.verse.deleteMany({ where: { id: { in: ALL_IDS } } });
  }

  async function seedVerses() {
    await prisma.verse.createMany({
      data: [
        ...VERSES.map((v) => ({
          ...v,
          text: textOf(v.id),
          thought: `Thought on ${v.id}.`,
          seasons: [],
          status: VerseStatus.APPROVED,
          reviewedBy: 'Pastor Test',
          reviewedAt: new Date(),
        })),
        {
          ...DRAFT,
          text: textOf(DRAFT.id),
          thought: 'Draft thought.',
          seasons: [],
          status: VerseStatus.DRAFT,
        },
      ],
    });
  }

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: unknown) => void logs.push(String(m)));
    }
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, WordMorningModule, PushSenderModule],
    })
      .overrideProvider(WORD_CLOCK)
      .useValue(() => pinned)
      .overrideProvider(PushProvider)
      .useValue(fake)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    morning = app.get(WordMorningService);
    sender = app.get(PushSenderService);
    await cleanUp();
    const others = await prisma.verse.findMany({
      where: { status: VerseStatus.APPROVED },
      select: { id: true },
    });
    setAside = others.map((v) => v.id);
    await prisma.verse.updateMany({
      where: { id: { in: setAside } },
      data: { status: VerseStatus.RETIRED },
    });
    await seedVerses();
  });

  beforeEach(() => {
    pinned = API_NOW;
    fake.sent = [];
    morning.pageSize = 200;
  });

  afterAll(async () => {
    if (prisma) {
      await cleanUp();
      await prisma.verse.updateMany({
        where: { id: { in: setAside } },
        data: { status: VerseStatus.APPROVED },
      });
    }
    jest.restoreAllMocks();
    await app?.close();
  });

  describe('GET /v1/me/word-of-the-day', () => {
    it('computes a personal word with a reason, saves it, and returns the same one again', async () => {
      const u = await newUser({
        prayers: ['Lord, provide for our rent and bills this month.'],
      });
      const first = await getWord(u).expect(200);
      const word = dataOf(first);
      expect(Object.keys(word).sort()).toEqual(
        [
          'date',
          'verseId',
          'ref',
          'book',
          'chapter',
          'verse',
          'verseEnd',
          'text',
          'translation',
          'thought',
          'reason',
          'source',
        ].sort(),
      );
      expect(word).toMatchObject({
        date: DAY,
        translation: 'KJV',
        source: 'personal',
        reason: "Because you've been praying about God's provision this week.",
      });
      expect(['PHP.4.19', 'MAT.6.33']).toContain(word.verseId);
      expect(word.text).toBe(textOf(word.verseId));
      expect(word.ref).toBe(
        word.verseId === 'PHP.4.19' ? 'Philippians 4:19' : 'Matthew 6:33',
      );

      const row = await wordRow(u);
      expect(row).toMatchObject({ verseId: word.verseId, source: 'PERSONAL' });
      expect(row?.signals).toMatchObject({
        reason: { kind: 'prayer', theme: 'provision' },
      });
      const scores = await prisma.userThemeScore.findMany({
        where: { userId: u.id },
      });
      expect(scores.find((s) => s.theme === 'provision')?.score).toBe(1);

      // later the same day, with new signals: still the same word
      pinned = new Date(API_NOW.getTime() + 6 * 3_600_000);
      await prisma.chapterRead.create({
        data: {
          userId: u.id,
          book: 'PRO',
          chapter: 3,
          firstReadAt: pinned,
          lastReadAt: pinned,
        },
      });
      const again = await getWord(u, DAY).expect(200);
      expect(dataOf(again)).toEqual(word);
      expect(await prisma.wordOfTheDay.count({ where: { userId: u.id } })).toBe(
        1,
      );
    });

    it('never picks a DRAFT verse, and replaces a word whose verse was retired', async () => {
      const u = await newUser({
        prayers: ['Provide money for my business and my job.'],
      });
      const word = dataOf(await getWord(u).expect(200));
      expect(word.verseId).not.toBe(DRAFT.id);
      await prisma.verse.update({
        where: { id: word.verseId },
        data: { status: VerseStatus.RETIRED },
      });
      try {
        const next = dataOf(await getWord(u).expect(200));
        expect(next.verseId).not.toBe(word.verseId);
        expect(next.verseId).not.toBe(DRAFT.id);
        expect(
          await prisma.wordOfTheDay.count({ where: { userId: u.id } }),
        ).toBe(1);
      } finally {
        await prisma.verse.update({
          where: { id: word.verseId },
          data: { status: VerseStatus.APPROVED },
        });
      }
    });

    it('ten requests at once save one row and all get the same word', async () => {
      const u = await newUser({
        prayers: ['Give me peace, I am so anxious and worried.'],
      });
      const results = await Promise.all(
        Array.from({ length: 10 }, () => getWord(u)),
      );
      for (const r of results) expect(r.status).toBe(200);
      const bodies = new Set(results.map((r) => JSON.stringify(dataOf(r))));
      expect(bodies.size).toBe(1);
      expect(await prisma.wordOfTheDay.count({ where: { userId: u.id } })).toBe(
        1,
      );
    });

    it('opted out and new users get the shared list: one verse for everyone, no reason', async () => {
      const out = await newUser({
        optIn: false,
        prayers: ['Provide for my rent.'],
      });
      const fresh = await newUser({
        activeDays: 2,
        prayers: ['Heal my back.'],
      });
      const empty = await newUser({ activeDays: 0 });
      // an opted-out user's stored profile goes
      await prisma.userThemeScore.create({
        data: { userId: out.id, theme: 'provision', score: 1 },
      });
      const words = await Promise.all(
        [out, fresh, empty].map(async (u) =>
          dataOf(await getWord(u).expect(200)),
        ),
      );
      for (const w of words) {
        expect(w).toMatchObject({ source: 'shared', reason: null, date: DAY });
        expect(w.verseId).toBe(words[0].verseId);
      }
      expect((await wordRow(out))?.source).toBe('SHARED_LIST');
      expect((await wordRow(out))?.signals).toEqual({
        shared: 'optedOut',
        season: null,
      });
      expect((await wordRow(fresh))?.signals).toEqual({
        shared: 'newUser',
        season: null,
      });
      expect(
        await prisma.userThemeScore.count({ where: { userId: out.id } }),
      ).toBe(0);
      // the next day's shared verse is another one
      const tomorrow = dataOf(await getWord(out, addDays(DAY, 1)).expect(200));
      expect(tomorrow.verseId).not.toBe(words[0].verseId);
    });

    it('dates: yesterday to tomorrow on the user’s own calendar', async () => {
      // 03:00 on the 16th in Los Angeles while Lagos is at 11:00
      const la = await newUser({
        timezone: LA,
        prayers: ['Strength for today.'],
      });
      expect(dataOf(await getWord(la).expect(200)).date).toBe(DAY);
      pinned = new Date('2026-06-16T23:30:00Z');
      const lagos = await newUser({
        prayers: ['Strength for today.'],
        today: '2026-06-17',
      });
      expect(dataOf(await getWord(lagos).expect(200)).date).toBe('2026-06-17');
      expect(dataOf(await getWord(la).expect(200)).date).toBe(DAY);
      await getWord(la, '2026-06-15').expect(200);
      await getWord(la, '2026-06-17').expect(200);
      const far = await getWord(la, '2026-06-18').expect(400);
      expect(codeOf(far)).toBe('WORD_DATE_OUT_OF_RANGE');
      expect(codeOf(await getWord(la, '2026-06-14').expect(400))).toBe(
        'WORD_DATE_OUT_OF_RANGE',
      );
      expect(codeOf(await getWord(la, '16-06-2026').expect(400))).toBe(
        'VALIDATION_FAILED',
      );
      expect(codeOf(await getWord(la, '2026-02-30').expect(400))).toBe(
        'VALIDATION_FAILED',
      );
    });

    it('needs a session', async () => {
      await http().get('/v1/me/word-of-the-day').expect(401);
      await http().post('/v1/me/word-of-the-day/feedback').send({}).expect(401);
    });

    it('the reason and saved signals never carry the prayer’s words', async () => {
      const secret = 'Okafor';
      const u = await newUser({
        prayers: [
          `Provide money for the rent at Flat 4B before Mr ${secret} evicts us; I am anxious.`,
          `Heal my mum, chemo at LUTH on Friday, give her strength.`,
        ],
      });
      const word = dataOf(await getWord(u).expect(200));
      const row = await wordRow(u);
      const blob =
        `${word.reason} ${JSON.stringify(row?.signals)}`.toLowerCase();
      for (const s of [
        'okafor',
        'rent',
        'flat',
        'evicts',
        'mum',
        'chemo',
        'luth',
        'friday',
      ]) {
        expect(blob).not.toMatch(new RegExp(`\\b${s}\\b`));
      }
      expect(logs.join('\n')).not.toMatch(/Okafor|chemo/);
    });
  });

  describe('POST /v1/me/word-of-the-day/feedback', () => {
    it('stores feedback once per verse and kind; a repeat refreshes its time', async () => {
      const u = await newUser({ prayers: ['Give me wisdom for my exams.'] });
      const word = dataOf(await getWord(u).expect(200));
      await feedback(u, { verseId: word.verseId, kind: 'spoke_to_me' }).expect(
        204,
      );
      const first = await prisma.verseFeedback.findMany({
        where: { userId: u.id },
      });
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({
        verseId: word.verseId,
        kind: 'SPOKE_TO_ME',
      });

      pinned = new Date(API_NOW.getTime() + 60_000);
      await feedback(u, { verseId: word.verseId, kind: 'spoke_to_me' }).expect(
        204,
      );
      await feedback(u, { verseId: word.verseId, kind: 'saved' }).expect(204);
      await Promise.all([
        feedback(u, { verseId: word.verseId, kind: 'shared' }).expect(204),
        feedback(u, { verseId: word.verseId, kind: 'shared' }).expect(204),
      ]);
      const rows = await prisma.verseFeedback.findMany({
        where: { userId: u.id },
        orderBy: { kind: 'asc' },
      });
      expect(rows.map((r) => r.kind)).toEqual([
        'SPOKE_TO_ME',
        'SAVED',
        'SHARED',
      ]);
      expect(rows[0].createdAt).toEqual(pinned);
    });

    it('only for a verse that was your word; kinds are checked', async () => {
      const u = await newUser();
      const other = await newUser({ prayers: ['Peace in my home.'] });
      const word = dataOf(await getWord(other).expect(200));
      expect(
        codeOf(
          await feedback(u, { verseId: word.verseId, kind: 'saved' }).expect(
            404,
          ),
        ),
      ).toBe('VERSE_NOT_FOUND');
      expect(
        codeOf(
          await feedback(u, { verseId: 'NOPE.1.1', kind: 'saved' }).expect(404),
        ),
      ).toBe('VERSE_NOT_FOUND');
      expect(
        codeOf(
          await feedback(other, {
            verseId: word.verseId,
            kind: 'loved',
          }).expect(400),
        ),
      ).toBe('VALIDATION_FAILED');
      expect(codeOf(await feedback(other, { kind: 'saved' }).expect(400))).toBe(
        'VALIDATION_FAILED',
      );
    });

    it('feedback feeds the profile: spoke to me raises its themes, skipped lowers them', async () => {
      const u = await newUser({
        prayers: ['Help me at work, my boss and my job.'],
      });
      const word = dataOf(await getWord(u).expect(200));
      const themes = VERSES.find((v) => v.id === word.verseId)!.themes;
      await feedback(u, { verseId: word.verseId, kind: 'spoke_to_me' }).expect(
        204,
      );
      await getWord(u, addDays(DAY, 1)).expect(200);
      const after = await prisma.userThemeScore.findMany({
        where: { userId: u.id },
      });
      for (const t of themes)
        expect(after.find((s) => s.theme === t)?.score ?? 0).toBeGreaterThan(0);

      const v = await newUser({
        prayers: ['Help me at work, my boss and my job.'],
      });
      const w = dataOf(await getWord(v).expect(200));
      const before = await prisma.userThemeScore.findMany({
        where: { userId: v.id },
      });
      await feedback(v, { verseId: w.verseId, kind: 'skipped' }).expect(204);
      await getWord(v, addDays(DAY, 1)).expect(200);
      const lowered = await prisma.userThemeScore.findMany({
        where: { userId: v.id },
      });
      const t0 = VERSES.find((x) => x.id === w.verseId)!.themes[0];
      const was = before.find((s) => s.theme === t0)?.score ?? 0;
      const now = lowered.find((s) => s.theme === t0)?.score ?? 0;
      expect(now).toBeLessThanOrEqual(was);
    });
  });

  describe('hourly job', () => {
    it('computes at 02:00 local, zone by zone, and queues the morning push once', async () => {
      const ada = await newUser({
        timezone: LAGOS,
        prayers: ['Provide for us.'],
      });
      const lena = await newUser({
        timezone: LA,
        quietTime: 'EVENING',
        prayers: ['Peace for my mind.'],
      });
      const ravi = await newUser({
        timezone: KOLKATA,
        today: DAY,
        prayers: ['Wisdom please.'],
      });
      const sita = await newUser({
        timezone: KATHMANDU,
        today: DAY,
        quietTime: 'AFTERNOON',
      });
      const ken = await newUser({ timezone: TOKYO });

      const lagos = await run(LAGOS_2AM);
      expect(lagos.noVerses).toBe(false);
      expect(await wordRow(ada)).not.toBeNull();
      for (const u of [lena, ravi, sita, ken])
        expect(
          await prisma.wordOfTheDay.count({ where: { userId: u.id } }),
        ).toBe(0);
      // 07:00 local for everyone, a morning quiet time too
      const [adaPush] = await pushRows(ada);
      expect(adaPush.sendAfter.toISOString()).toBe('2026-06-16T06:00:00.000Z');
      expect(adaPush).toMatchObject({
        status: 'PENDING',
        channelId: 'reminders',
        inboxItemId: null,
        batchKey: `word:${DAY}`,
      });
      expect((await wordRow(ada))?.pushQueuedAt).toEqual(LAGOS_2AM);

      // same hour again, and a retry: nothing new
      await run(new Date(LAGOS_2AM.getTime() + 20 * 60_000));
      expect(await pushRows(ada)).toHaveLength(1);

      await run(INDIA_2AM);
      expect(localDateFromDb((await wordRow(ravi))!.localDate)).toBe(DAY);
      expect((await pushRows(ravi))[0].sendAfter.toISOString()).toBe(
        '2026-06-16T01:30:00.000Z',
      );
      expect((await pushRows(sita))[0].sendAfter.toISOString()).toBe(
        '2026-06-16T01:15:00.000Z',
      );
      expect(
        await prisma.wordOfTheDay.count({ where: { userId: lena.id } }),
      ).toBe(0);

      await run(LA_2AM);
      expect(await wordRow(lena)).not.toBeNull();
      expect((await pushRows(lena))[0].sendAfter.toISOString()).toBe(
        '2026-06-16T14:00:00.000Z',
      );
      expect(
        await prisma.wordOfTheDay.count({ where: { userId: ken.id } }),
      ).toBe(0);
      expect(await pushRows(ada, lena, ravi, sita, ken)).toHaveLength(4);
    });

    it('a spring-forward day with no 02:00 is computed at 03:00, push at 07:00', async () => {
      // 14 March 2027 in New York: 01:59 EST → 03:00 EDT
      const day = '2027-03-14';
      const nora = await newUser({ timezone: 'America/New_York', today: day });
      await run(new Date('2027-03-14T06:01:00Z'));
      expect(await wordRow(nora, day)).toBeNull();
      await run(new Date('2027-03-14T07:01:00Z'));
      expect(await wordRow(nora, day)).not.toBeNull();
      const [push] = await pushRows(nora);
      expect(push.sendAfter.toISOString()).toBe('2027-03-14T11:00:00.000Z');
      await run(new Date('2027-03-14T08:01:00Z'));
      expect(await pushRows(nora)).toHaveLength(1);
    });

    it('sends the push at its time with the verse ref and text, never the reason', async () => {
      const ada = await newUser({
        prayers: ['Provide for us, Lord, the rent is due.'],
      });
      await run(LAGOS_2AM);
      const word = (await wordRow(ada))!;
      const verse = await prisma.verse.findUniqueOrThrow({
        where: { id: word.verseId },
      });

      await sender.sendDue(new Date('2026-06-16T05:59:00Z'));
      expect(fake.sent.filter((m) => m.to === ada.pushToken)).toHaveLength(0);
      await sender.sendDue(new Date('2026-06-16T06:00:30Z'));
      const mine = fake.sent.filter((m) => m.to === ada.pushToken);
      expect(mine).toHaveLength(1);
      const ref = VERSES.find((v) => v.id === verse.id)!;
      const name = { PHP: 'Philippians', MAT: 'Matthew' }[
        ref.book as 'PHP' | 'MAT'
      ];
      expect(mine[0]).toMatchObject({
        title: 'Your word for today',
        body: `${name} ${ref.chapter}:${ref.verse} · “${verse.text}”`,
        channelId: 'reminders',
        data: { url: '/verse-of-the-day' },
      });
      expect(mine[0].body).not.toContain(word.reason!);
      expect(mine[0].body).not.toMatch(/rent/);
      const [row] = await pushRows(ada);
      expect(row.status).toBe('SENT');
    });

    it('reminders off, no device, inactive and suspended users', async () => {
      const off = await newUser({ reminders: false, prayers: ['Provide.'] });
      const noDevice = await newUser({ device: false, prayers: ['Provide.'] });
      const idle = await newUser({ device: false, activeDays: 0 });
      const suspended = await newUser({ prayers: ['Provide.'] });
      await prisma.user.update({
        where: { id: suspended.id },
        data: { suspendedAt: new Date() },
      });

      const result = await run(LAGOS_2AM);
      expect(await wordRow(off)).not.toBeNull();
      expect(await wordRow(noDevice)).not.toBeNull();
      expect(await wordRow(idle)).toBeNull();
      expect(await wordRow(suspended)).toBeNull();
      expect(await pushRows(off, noDevice, idle, suspended)).toHaveLength(0);
      expect(result.pushOff).toBeGreaterThanOrEqual(2);

      // a word asked for before the job still gets its morning push
      const early = await newUser({ prayers: ['Provide.'] });
      pinned = new Date('2026-06-16T00:10:00Z');
      const asked = dataOf(await getWord(early).expect(200));
      await run(LAGOS_2AM);
      expect((await wordRow(early))?.verseId).toBe(asked.verseId);
      expect(await pushRows(early)).toHaveLength(1);
    });

    it('pages through users', async () => {
      const users = await Promise.all(
        Array.from({ length: 5 }, () => newUser({ prayers: ['Provide.'] })),
      );
      morning.pageSize = 2;
      await run(LAGOS_2AM);
      for (const u of users) expect(await pushRows(u)).toHaveLength(1);
    });

    it('a user deleted mid-run is skipped, not a failure', async () => {
      const early = await newUser({ prayers: ['Provide.'] });
      const late = await newUser({ prayers: ['Provide.'] });
      const words = (morning as unknown as { words: WordOfTheDayService })
        .words;
      const ensure = words.ensure.bind(words) as WordOfTheDayService['ensure'];
      const spy = jest
        .spyOn(words, 'ensure')
        .mockImplementation(async (userId, ...rest) => {
          // gone before their word is saved
          if (userId === early.id)
            await prisma.user.delete({ where: { id: early.id } });
          const word = await ensure(userId, ...rest);
          // gone between the word and the push claim
          if (userId === late.id)
            await prisma.user.delete({ where: { id: late.id } });
          return word;
        });
      try {
        const result = await run(LAGOS_2AM);
        expect(result.failed).toBe(0);
        expect(result.gone).toBe(2);
      } finally {
        spy.mockRestore();
      }
      expect(await pushRows(early, late)).toHaveLength(0);
    });

    it('logs counts only, never ids or emails', async () => {
      const u = await newUser({ prayers: ['Provide.'] });
      logs.length = 0;
      await run(LAGOS_2AM);
      const text = logs.join('\n');
      expect(text).toMatch(/Word of the day: \d+ zones/);
      expect(text).not.toContain(u.id);
      expect(text).not.toContain(u.email);
    });
  });

  describe('worker', () => {
    it('WorkerModule loads the job; one hourly schedule at minute 1 UTC under a fixed id', async () => {
      const imports = Reflect.getMetadata('imports', WorkerModule) as unknown[];
      expect(imports).toContain(WordOfTheDayJobModule);
      const upsertJobScheduler = jest.fn().mockResolvedValue(undefined);
      const processor = new WordOfTheDayProcessor(
        { upsertJobScheduler } as unknown as Queue,
        morning,
      );
      await processor.onApplicationBootstrap();
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        WORD_OF_THE_DAY_SCHEDULER_ID,
        { pattern: '1 * * * *', tz: 'UTC' },
        { name: WORD_OF_THE_DAY_JOB.HOURLY, opts: WORD_OF_THE_DAY_JOB_OPTIONS },
      );
      const spy = jest.spyOn(morning, 'run').mockResolvedValue({} as never);
      await processor.process();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });
  });

  describe('nothing approved', () => {
    it('GET answers WORD_NOT_AVAILABLE and the job does not fail', async () => {
      const u = await newUser({ prayers: ['Provide.'] });
      const shared = await newUser({ optIn: false });
      await prisma.verse.updateMany({
        where: { id: { in: VERSES.map((v) => v.id) } },
        data: { status: VerseStatus.RETIRED },
      });
      try {
        expect(codeOf(await getWord(u).expect(404))).toBe('WORD_NOT_AVAILABLE');
        expect(codeOf(await getWord(shared).expect(404))).toBe(
          'WORD_NOT_AVAILABLE',
        );
        const result = await run(LAGOS_2AM);
        expect(result).toMatchObject({
          noVerses: true,
          words: 0,
          pushQueued: 0,
        });
        expect(await wordRow(u)).toBeNull();
      } finally {
        await prisma.verse.updateMany({
          where: { id: { in: VERSES.map((v) => v.id) } },
          data: { status: VerseStatus.APPROVED },
        });
      }
    });
  });

  describe('account deletion', () => {
    it('removes the user’s words, feedback and theme scores', async () => {
      const u = await newUser({ prayers: ['Provide.'] });
      const word = dataOf(await getWord(u).expect(200));
      await feedback(u, { verseId: word.verseId, kind: 'saved' }).expect(204);
      await run(LAGOS_2AM);
      expect(
        await prisma.userThemeScore.count({ where: { userId: u.id } }),
      ).toBeGreaterThan(0);
      await bearer(http().delete('/v1/me'), u.token)
        .send({ password: PASSWORD })
        .expect(200);
      expect(await prisma.wordOfTheDay.count({ where: { userId: u.id } })).toBe(
        0,
      );
      expect(
        await prisma.verseFeedback.count({ where: { userId: u.id } }),
      ).toBe(0);
      expect(
        await prisma.userThemeScore.count({ where: { userId: u.id } }),
      ).toBe(0);
      expect(await prisma.pushOutbox.count({ where: { userId: u.id } })).toBe(
        0,
      );
    });
  });
});
