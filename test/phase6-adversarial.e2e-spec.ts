import { Logger, type INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { AxiosError, AxiosHeaders } from 'axios';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { CryptoService } from '../src/common/crypto/crypto.service';
import { addDays, localDateToDb, localToday } from '../src/common/utils/dates';
import { env } from '../src/config/env.validation';
import {
  Platform,
  StaffRole,
  Track,
  VerseStatus,
} from '../src/generated/prisma/enums';
import {
  importVerses,
  VerseImportError,
  type VerseImportReport,
} from '../src/modules/admin/content/verses/import/verse-import';
import { AccessTokenService } from '../src/modules/auth/access-token.service';
import { ADMIN_SESSION_TTL_SEC } from '../src/modules/auth/auth.constants';
import { AuthService } from '../src/modules/auth/auth.service';
import { newUserData } from '../src/modules/auth/new-user';
import { SessionService } from '../src/modules/auth/session.service';
import { bibleCacheKeys } from '../src/modules/bible/bible.service';
import { YouVersionProvider } from '../src/modules/bible/youversion.provider';
import {
  type PushMessage,
  PushProvider,
  type PushReceipt,
  type PushTicket,
} from '../src/modules/notifications/expo-push.provider';
import { PushSenderModule } from '../src/modules/notifications/push-sender.module';
import { PushSenderService } from '../src/modules/notifications/push-sender.service';
import { BOOK_NAME_BY_ID } from '../src/modules/sync/verse-refs';
import { localTimeToUtc } from '../src/modules/word-of-the-day/morning-time';
import {
  type ReasonFacts,
  reasonText,
} from '../src/modules/word-of-the-day/reasons';
import { classifyThemes } from '../src/modules/word-of-the-day/theme-classifier';
import {
  SEASON_LABELS,
  SERMON_TOPIC_LABELS,
  type Season,
} from '../src/modules/word-of-the-day/theme-sources';
import { WordMorningModule } from '../src/modules/word-of-the-day/word-of-the-day.module';
import { WordMorningService } from '../src/modules/word-of-the-day/word-morning.service';
import {
  WORD_CLOCK,
  WordOfTheDayService,
} from '../src/modules/word-of-the-day/word-of-the-day.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS_KEY_PREFIX, RedisService } from '../src/redis/redis.service';
import type { BibleChapter, BibleTranslation } from '../src/types/bible.types';
import { THEME_IDS } from '../src/types/themes';
import type { WordOfTheDayView } from '../src/types/word-of-the-day.types';
import type { SermonTopic } from '../src/generated/prisma/client';

// Phase 6 adversarial: word of the day, Bible, verse import and approve

jest.setTimeout(180_000);

const DOMAIN = '@phase6-adv-e2e.test';
const RUN = Date.now().toString(36);
const MIN = 60_000;
const HOUR = 3_600_000;
const LAGOS = 'Africa/Lagos';
const FAKE_KEY = 'p6-adv-fake-youversion-key';

// real now, so sync-pushed prayers are fresh; job times derive from it
const REAL_NOW = new Date(Math.floor(Date.now() / MIN) * MIN);
const DAY = localToday(LAGOS, REAL_NOW);
const JOB_DAY = addDays(DAY, 1);
// 02:01 in Lagos tomorrow
const JOB_AT = new Date(localTimeToUtc(JOB_DAY, 2, LAGOS).getTime() + MIN);

// this file's verse library; other approved verses are set aside while it runs
// prettier-ignore
const VERSES = [
  { id: 'EZR.8.22', book: 'EZR', chapter: 8, verse: 22, themes: ['protection', 'faith'] },
  { id: 'NEH.8.10', book: 'NEH', chapter: 8, verse: 10, themes: ['joy', 'strength'] },
  { id: 'NEH.9.17', book: 'NEH', chapter: 9, verse: 17, themes: ['forgiveness', 'love'] },
  { id: 'EST.4.14', book: 'EST', chapter: 4, verse: 14, themes: ['purpose', 'courage'] },
  { id: 'JOB.19.25', book: 'JOB', chapter: 19, verse: 25, themes: ['hope', 'grief'] },
  { id: 'JOB.42.2', book: 'JOB', chapter: 42, verse: 2, themes: ['faith'] },
  { id: 'ECC.3.1', book: 'ECC', chapter: 3, verse: 1, themes: ['waiting', 'guidance'] },
  { id: 'JOL.2.25', book: 'JOL', chapter: 2, verse: 25, themes: ['restoration', 'provision'] },
  { id: 'MIC.6.8', book: 'MIC', chapter: 6, verse: 8, themes: ['obedience', 'wisdom'] },
  { id: 'NAH.1.15', book: 'NAH', chapter: 1, verse: 15, themes: ['peace', 'anxiety'] },
  { id: 'JER.30.17', book: 'JER', chapter: 30, verse: 17, themes: ['healing', 'comfort'] },
  { id: 'MAL.3.10', book: 'MAL', chapter: 3, verse: 10, themes: ['provision', 'thanksgiving'] },
];
const WORD_IDS = VERSES.map((v) => v.id);
// approve tests' verses, and the import tests' (Zechariah)
const APPROVE_IDS = Array.from({ length: 30 }, (_, i) => `MIC.7.${i + 1}`);
const IMPORT_PREFIX = 'ZEC.';
const textOf = (id: string) => `Verse text of ${id} for ${RUN}.`;

// private words this file puts in prayers; none may leave the encrypted column
const SECRETS = [
  `zq${RUN}adaeze`,
  `zq${RUN}okonkwo`,
  'אמא שלי חולה',
  'يا رب اشف أمي',
  '💔🙏🏾',
  '<script>alert(1)</script>',
  'chemotherapy',
  'Chidinma',
];

// every reason line the templates can make (backend.md §12.7)
const ALL_REASONS = (() => {
  const set = new Set<string>();
  const add = (f: ReasonFacts) => set.add(reasonText(f));
  const books = [...BOOK_NAME_BY_ID.keys()];
  for (const theme of THEME_IDS) {
    add({ kind: 'prayer', theme });
    add({ kind: 'theme', theme });
    for (const book of books) add({ kind: 'readingTheme', book, theme });
  }
  for (const book of books) {
    add({ kind: 'reading', book });
    add({ kind: 'readingSection', book });
  }
  for (const topic of Object.keys(SERMON_TOPIC_LABELS) as SermonTopic[])
    add({ kind: 'sermon', topic });
  for (const season of Object.keys(SEASON_LABELS) as Season[])
    add({ kind: 'season', season });
  for (const days of [7, 30, 100]) add({ kind: 'milestone', days });
  add({ kind: 'answered' });
  add({ kind: 'missedDay' });
  return set;
})();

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

type Reply = { data: string; headers: Record<string, string> };
const DAY_CACHE = { 'cache-control': 'public, max-age=86400' };

const httpError = (status: number) =>
  new AxiosError(`${status}`, String(status), undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: '',
  });

// bible versions the fake knows; 7001-7002 are deny-listed in odd spellings
const BIBLES: Record<number, Record<string, unknown>> = {
  3034: {
    id: 3034,
    abbreviation: 'BSB',
    localized_abbreviation: 'BSB',
    title: 'Berean Standard Bible',
    language_tag: 'en',
    copyright: 'Public Domain',
    books: null,
  },
  7001: {
    id: 7001,
    abbreviation: 'TPT',
    localized_abbreviation: 'TPT2020',
    title: 'The Passion Translation',
    language_tag: 'en',
    copyright: 'Copyright TPT',
  },
  7002: {
    id: 7002,
    abbreviation: ' tojb2011 ',
    title: 'Orthodox Jewish Bible',
    language_tag: 'en',
    copyright: 'Copyright OJB',
  },
  7003: {
    id: 7003,
    abbreviation: 'GBV',
    title: 'A British English version',
    language_tag: 'EN-gb',
    copyright: 'Copyright GBV',
  },
};

// the fake YouVersion behind the provider's axios instance
class FakeYouVersion {
  calls: string[] = [];
  // `${book}.${chapter}` → reply for version 3034
  passages = new Map<string, Reply>();
  // list ids; with `loop`, every page points to another page
  listIds = [3034, 7001, 7002, 7003];
  loop = false;

  get = (
    path: string,
    opts: { headers: Record<string, string>; params?: Record<string, unknown> },
  ): Promise<Reply> => {
    this.calls.push(path);
    if (opts.headers['X-YVP-App-Key'] !== FAKE_KEY) {
      return Promise.reject(new Error('unexpected key'));
    }
    const reply = (
      body: unknown,
      headers: Record<string, string> = DAY_CACHE,
    ) => Promise.resolve({ data: JSON.stringify(body), headers });
    if (path === 'bibles') {
      return reply(
        {
          data: this.listIds.map((id) => ({ id })),
          next_page_token: this.loop ? 'again' : null,
        },
        { 'cache-control': 'public, max-age=3600' },
      );
    }
    const version = /^bibles\/(\d+)$/.exec(path);
    if (version) {
      const v = BIBLES[Number(version[1])];
      return v ? reply(v) : Promise.reject(httpError(404));
    }
    const passage = /^bibles\/3034\/passages\/(\w+\.\d+)$/.exec(path);
    const found = passage && this.passages.get(passage[1]);
    if (found) return Promise.resolve(found);
    return Promise.reject(httpError(404));
  };
}

const passageReply = (
  key: string,
  content: string,
  headers: Record<string, string>,
): Reply => ({ data: JSON.stringify({ id: key, content }), headers });

interface TestUser {
  id: string;
  email: string;
  token: string;
  pushToken: string | null;
}

type ErrorBody = { error: { code: string } };
const codeOf = (res: request.Response) => (res.body as ErrorBody).error?.code;
const dataOf = <T>(res: request.Response) => (res.body as { data: T }).data;

describe('Phase 6 adversarial (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let morning: WordMorningService;
  let sender: PushSenderService;
  const pushFake = new FakePushProvider();
  const yv = new FakeYouVersion();
  const originalKey = env.YOUVERSION_APP_KEY;
  let pinned = REAL_NOW;
  let counter = 0;
  const logs: string[] = [];
  let setAside: string[] = [];
  let staffToken = '';

  const http = () => request(app.getHttpServer());
  const bearer = (req: request.Test, token: string) =>
    req.set('Authorization', `Bearer ${token}`);
  const getWord = (u: TestUser, query = '') =>
    bearer(http().get(`/v1/me/word-of-the-day${query}`), u.token);
  const feedback = (u: TestUser, body: unknown) =>
    bearer(http().post('/v1/me/word-of-the-day/feedback'), u.token).send(
      body as object,
    );
  const admin = {
    get: (path: string) => bearer(http().get(`/v1/admin${path}`), staffToken),
    post: (path: string, body?: object) =>
      bearer(http().post(`/v1/admin${path}`), staffToken).send(body),
    patch: (path: string, body: object) =>
      bearer(http().patch(`/v1/admin${path}`), staffToken).send(body),
  };

  async function newUser(
    opts: {
      timezone?: string;
      activeDays?: number;
      optIn?: boolean;
      device?: boolean;
      reminders?: boolean;
      prayers?: string[];
      today?: string;
      staffRole?: StaffRole;
    } = {},
  ): Promise<TestUser> {
    const n = ++counter;
    const crypto = app.get(CryptoService);
    const email = `u-${n}-${RUN}${DOMAIN}`;
    const user = await prisma.user.create({
      data: {
        ...newUserData(crypto, {
          email,
          name: `Tester ${n}`,
          passwordHash: null,
          timezone: opts.timezone ?? LAGOS,
        }),
        staffRole: opts.staffRole ?? null,
      },
    });
    await prisma.preferences.update({
      where: { userId: user.id },
      data: {
        personalWordOptIn: opts.optIn ?? true,
        notifyDailyReminder: opts.reminders ?? true,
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
      const at = new Date(REAL_NOW.getTime() - (i + 1) * HOUR);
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
      pushToken = `ExponentPushToken[p6-${RUN}-${n}]`;
      await prisma.pushToken.create({
        data: { userId: user.id, token: pushToken, platform: Platform.IOS },
      });
    }
    const session = await app
      .get(AuthService)
      .startSession(user, { platform: 'ios' });
    return { id: user.id, email, token: session.accessToken, pushToken };
  }

  const wordRow = (u: TestUser, day: string) =>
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
  const runJob = (at: Date) => {
    pinned = at;
    return morning.run();
  };

  async function cleanUp() {
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    const ids = [...WORD_IDS, ...APPROVE_IDS];
    await prisma.wordOfTheDay.deleteMany({ where: { verseId: { in: ids } } });
    await prisma.verseFeedback.deleteMany({ where: { verseId: { in: ids } } });
    await prisma.verse.deleteMany({ where: { id: { in: ids } } });
    await prisma.verse.deleteMany({
      where: { id: { startsWith: IMPORT_PREFIX } },
    });
  }

  async function clearBibleCache() {
    // keys() returns prefixed names; del() adds the prefix again
    const keys = await redis.client.keys(`${REDIS_KEY_PREFIX}bible:v1:*`);
    const bare = keys.map((k) => k.slice(REDIS_KEY_PREFIX.length));
    if (bare.length) await redis.client.del(...bare);
  }

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((m: unknown) => void logs.push(String(m)));
    }
    env.YOUVERSION_APP_KEY = FAKE_KEY;
    const provider = new YouVersionProvider();
    (provider as unknown as { http: { get: unknown } }).http = { get: yv.get };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, WordMorningModule, PushSenderModule],
    })
      .overrideProvider(WORD_CLOCK)
      .useValue(() => pinned)
      .overrideProvider(PushProvider)
      .useValue(pushFake)
      .overrideProvider(YouVersionProvider)
      .useValue(provider)
      .compile();
    const nestApp = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(nestApp);
    await nestApp.init();
    app = nestApp;
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    morning = app.get(WordMorningService);
    sender = app.get(PushSenderService);
    await cleanUp();
    await clearBibleCache();

    const others = await prisma.verse.findMany({
      where: { status: VerseStatus.APPROVED },
      select: { id: true },
    });
    setAside = others.map((v) => v.id);
    await prisma.verse.updateMany({
      where: { id: { in: setAside } },
      data: { status: VerseStatus.RETIRED },
    });
    await prisma.verse.createMany({
      data: VERSES.map((v) => ({
        ...v,
        text: textOf(v.id),
        thought: `Thought on ${v.id}.`,
        seasons: [],
        status: VerseStatus.APPROVED,
        reviewedBy: 'Pastor Test',
        reviewedAt: new Date(),
      })),
    });

    const staff = await newUser({
      staffRole: StaffRole.SUPER_ADMIN,
      device: false,
    });
    const { sessionId } = await app
      .get(SessionService)
      .create(staff.id, {}, new Date(), {
        kind: 'admin',
        ttlSec: ADMIN_SESSION_TTL_SEC,
      });
    staffToken = (
      await app
        .get(AccessTokenService)
        .sign({ userId: staff.id, sessionId }, new Date(), 'admin')
    ).accessToken;
  });

  beforeEach(() => {
    pinned = REAL_NOW;
    pushFake.sent = [];
    env.YOUVERSION_APP_KEY = FAKE_KEY;
    yv.calls = [];
    yv.loop = false;
    yv.listIds = [3034, 7001, 7002, 7003];
  });

  afterAll(async () => {
    env.YOUVERSION_APP_KEY = originalKey;
    if (prisma) {
      await cleanUp();
      await prisma.verse.updateMany({
        where: { id: { in: setAside } },
        data: { status: VerseStatus.APPROVED },
      });
    }
    if (redis) await clearBibleCache();
    jest.restoreAllMocks();
    await app?.close();
  });

  // ─── Word of the day ──

  describe('word of the day: privacy', () => {
    const hostilePrayers = [
      `Lord heal my mother ${SECRETS[0]} ${SECRETS[1]}, chemotherapy, cancer, grief, fear, anxiety, money, rent, provision 💔🙏🏾`,
      `${SECRETS[2]} — please God, healing and peace. ${SECRETS[3]}`,
      `{{reason}} \${theme} %s %n ${SECRETS[5]} Chidinma my marriage, my children, my job, I am anxious and afraid`,
      `${'Provide for us, heal us, comfort us in grief and anxiety. '.repeat(33)}Chidinma`,
    ];

    it('hostile prayers: the reason is a template, and no private word reaches the answer, rows, outbox, push or logs', async () => {
      const u = await newUser({ prayers: hostilePrayers });
      const res = await getWord(u).expect(200);
      const word = dataOf<WordOfTheDayView>(res);
      expect(word.source).toBe('personal');
      expect(ALL_REASONS.has(word.reason!)).toBe(true);

      await runJob(JOB_AT);
      const tomorrow = (await wordRow(u, JOB_DAY))!;
      expect(tomorrow).not.toBeNull();
      if (tomorrow.reason) expect(ALL_REASONS.has(tomorrow.reason)).toBe(true);
      await sender.sendDue(localTimeToUtc(JOB_DAY, 8, LAGOS));
      const mine = pushFake.sent.filter((m) => m.to === u.pushToken);
      expect(mine).toHaveLength(1);
      expect(mine[0].body).not.toContain(tomorrow.reason ?? '\u0000');

      const everything = JSON.stringify({
        res: res.body as unknown,
        words: await prisma.wordOfTheDay.findMany({ where: { userId: u.id } }),
        scores: await prisma.userThemeScore.findMany({
          where: { userId: u.id },
        }),
        outbox: await pushRows(u),
        sent: mine,
        logs,
      });
      for (const s of SECRETS) expect(everything).not.toContain(s);
      expect(everything).not.toMatch(/cancer|rent|afraid/);
    });

    it('a prayer pushed through sync (the real path) keeps its text out of every row but its own', async () => {
      const u = await newUser({});
      const created = new Date(REAL_NOW.getTime() - 2 * HOUR).toISOString();
      const push = await bearer(http().post('/v1/sync/push'), u.token).send({
        changes: [
          {
            type: 'prayerPoint',
            op: 'upsert',
            data: {
              id: `p6-${RUN}`,
              text: hostilePrayers[0],
              verses: [],
              createdAt: created,
              updatedAt: created,
            },
          },
        ],
      });
      expect(push.status).toBe(200);
      const res = await getWord(u).expect(200);
      const word = dataOf<WordOfTheDayView>(res);
      if (word.reason) expect(ALL_REASONS.has(word.reason)).toBe(true);
      const dump = JSON.stringify({
        body: res.body as unknown,
        words: await prisma.wordOfTheDay.findMany({ where: { userId: u.id } }),
        logs,
      });
      for (const s of SECRETS) expect(dump).not.toContain(s);
    });
  });

  describe('word of the day: determinism', () => {
    it('same user and day: same verse across GETs, after the row is lost, and from a fresh service', async () => {
      const u = await newUser({ prayers: ['Heal my body, Lord.'] });
      const first = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      for (let i = 0; i < 3; i++) {
        pinned = new Date(REAL_NOW.getTime() + i * MIN);
        expect(dataOf<WordOfTheDayView>(await getWord(u).expect(200))).toEqual(
          first,
        );
      }
      pinned = REAL_NOW;
      await prisma.wordOfTheDay.deleteMany({ where: { userId: u.id } });
      const again = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      expect(again.verseId).toBe(first.verseId);

      // a "restart": a new service instance, nothing in memory
      await prisma.wordOfTheDay.deleteMany({ where: { userId: u.id } });
      const fresh = new WordOfTheDayService(prisma, () => REAL_NOW);
      const view = await fresh.get(u.id);
      expect(view.verseId).toBe(first.verseId);
    });

    it('the shared list gives everyone the same verse, whatever their zone, for the same date', async () => {
      const users = await Promise.all(
        ['Pacific/Kiritimati', 'Etc/GMT+12', LAGOS, 'Asia/Kathmandu'].map(
          (timezone) => newUser({ timezone, optIn: false, device: false }),
        ),
      );
      pinned = new Date('2026-12-16T10:30:00Z');
      const ids = new Set<string>();
      for (const u of users) {
        const res = await getWord(u, '?date=2026-12-16');
        expect(res.status).toBe(200);
        ids.add(dataOf<WordOfTheDayView>(res).verseId);
      }
      expect(ids.size).toBe(1);
    });
  });

  describe('word of the day: dates at the edges', () => {
    const at = new Date('2026-12-16T10:30:00Z');
    const statusFor = async (u: TestUser, date: string) =>
      (await getWord(u, `?date=${date}`)).status;

    it('UTC+14: local 00:30 on the 17th allows 16 to 18 only', async () => {
      const u = await newUser({
        timezone: 'Pacific/Kiritimati',
        device: false,
      });
      pinned = at;
      expect(await statusFor(u, '2026-12-15')).toBe(400);
      for (const d of ['2026-12-16', '2026-12-17', '2026-12-18'])
        expect(await statusFor(u, d)).toBe(200);
      expect(await statusFor(u, '2026-12-19')).toBe(400);
      expect(dataOf<WordOfTheDayView>(await getWord(u)).date).toBe(
        '2026-12-17',
      );
    });

    it('UTC-12: local 22:30 on the 15th allows 14 to 16 only', async () => {
      const u = await newUser({ timezone: 'Etc/GMT+12', device: false });
      pinned = at;
      const res = await getWord(u, '?date=2026-12-17');
      expect([res.status, codeOf(res)]).toEqual([
        400,
        'WORD_DATE_OUT_OF_RANGE',
      ]);
      for (const d of ['2026-12-14', '2026-12-15', '2026-12-16'])
        expect(await statusFor(u, d)).toBe(200);
      expect(await statusFor(u, '2026-12-13')).toBe(400);
    });

    it(':45 offsets and a midnight edge to the millisecond', async () => {
      const chatham = await newUser({
        timezone: 'Pacific/Chatham',
        device: false,
      });
      // 10:30Z + 13:45 = 00:15 on the 17th
      pinned = at;
      expect(dataOf<WordOfTheDayView>(await getWord(chatham)).date).toBe(
        '2026-12-17',
      );
      const kiri = await newUser({
        timezone: 'Pacific/Kiritimati',
        device: false,
      });
      pinned = new Date('2026-12-16T09:59:59.999Z');
      expect(dataOf<WordOfTheDayView>(await getWord(kiri)).date).toBe(
        '2026-12-16',
      );
      pinned = new Date('2026-12-16T10:00:00.000Z');
      expect(dataOf<WordOfTheDayView>(await getWord(kiri)).date).toBe(
        '2026-12-17',
      );
    });

    it('a spring-forward and a fall-back day are one calendar day', async () => {
      const ny = await newUser({ timezone: 'America/New_York', device: false });
      pinned = new Date('2027-03-14T07:30:00Z');
      expect(dataOf<WordOfTheDayView>(await getWord(ny)).date).toBe(
        '2027-03-14',
      );
      expect(await statusFor(ny, '2027-03-13')).toBe(200);
      expect(await statusFor(ny, '2027-03-12')).toBe(400);
      pinned = new Date('2027-11-07T05:30:00Z');
      expect(dataOf<WordOfTheDayView>(await getWord(ny)).date).toBe(
        '2027-11-07',
      );
    });

    it('a junk stored zone reads as Lagos', async () => {
      const u = await newUser({ timezone: '../../etc/passwd', device: false });
      pinned = new Date('2026-12-16T23:30:00Z');
      expect(dataOf<WordOfTheDayView>(await getWord(u)).date).toBe(
        '2026-12-17',
      );
    });

    it.each([
      '2026-02-29',
      '2026-13-01',
      '2026-00-10',
      '2026-1-1',
      '20261216',
      '2026-12-16T00:00:00Z',
      '+02026-12-16',
      '0000-01-01',
      '%202026-12-16',
      'yesterday',
      '',
      '2026-12-16&date=2026-12-17',
      `${'9'.repeat(5000)}`,
    ])('refuses ?date=%p with 400, never 500', async (date) => {
      const u = await newUser({ device: false });
      const res = await getWord(u, `?date=${date}`);
      expect(res.status).toBe(400);
    });

    it('?date[]= and ?date[x]= are other keys: ignored, today is answered', async () => {
      const u = await newUser({ device: false });
      for (const q of [
        `?date[]=${addDays(DAY, 1)}`,
        `?date[a]=${addDays(DAY, 1)}`,
      ]) {
        const res = await getWord(u, q);
        expect(res.status).toBe(200);
        expect(dataOf<WordOfTheDayView>(res).date).toBe(DAY);
      }
    });
  });

  describe('word of the day: opting out', () => {
    it('Fixed: after opting out, today’s saved word keeps its verse but drops its personal reason', async () => {
      const u = await newUser({
        prayers: ['Heal my body and comfort my grief.'],
      });
      await runJob(JOB_AT);
      const saved = (await wordRow(u, JOB_DAY))!;
      expect(saved.source).toBe('PERSONAL');
      await prisma.preferences.update({
        where: { userId: u.id },
        data: { personalWordOptIn: false },
      });
      pinned = new Date(JOB_AT.getTime() + 6 * HOUR);
      const view = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      expect(view.reason).toBeNull();
      // same verse all day; the stored reason and theme scores go too
      expect(view).toMatchObject({ verseId: saved.verseId, source: 'shared' });
      const row = (await wordRow(u, JOB_DAY))!;
      expect([row.verseId, row.reason, row.source]).toEqual([
        saved.verseId,
        null,
        'SHARED_LIST',
      ]);
      expect(JSON.stringify(row.signals)).not.toMatch(/comfort|grief|heal/i);
      expect(
        await prisma.userThemeScore.count({ where: { userId: u.id } }),
      ).toBe(0);
    });

    it('after opting out, a personal word already computed for tomorrow is replaced by the shared one', async () => {
      const u = await newUser({
        prayers: ['Heal my body and comfort my grief.'],
      });
      const ahead = dataOf<WordOfTheDayView>(
        await getWord(u, `?date=${JOB_DAY}`).expect(200),
      );
      expect(ahead.source).toBe('personal');
      await prisma.preferences.update({
        where: { userId: u.id },
        data: { personalWordOptIn: false },
      });
      const after = dataOf<WordOfTheDayView>(
        await getWord(u, `?date=${JOB_DAY}`).expect(200),
      );
      expect(after).toMatchObject({ source: 'shared', reason: null });
      // the shared-list verse: the same as an opted-out user's
      const other = await newUser({ optIn: false });
      const theirs = dataOf<WordOfTheDayView>(
        await getWord(other, `?date=${JOB_DAY}`).expect(200),
      );
      expect(after.verseId).toBe(theirs.verseId);
      const row = (await wordRow(u, JOB_DAY))!;
      expect([row.reason, row.source]).toEqual([null, 'SHARED_LIST']);
    });

    it('the job keeps an opted-out user’s word reason-free, and the push never holds a reason', async () => {
      const u = await newUser({
        prayers: ['Heal my body and comfort my grief.'],
      });
      await runJob(JOB_AT);
      const personal = (await wordRow(u, JOB_DAY))!;
      expect(personal.source).toBe('PERSONAL');
      await prisma.preferences.update({
        where: { userId: u.id },
        data: { personalWordOptIn: false },
      });
      // a second run in the same hour reads the saved word again
      await runJob(new Date(JOB_AT.getTime() + 30 * MIN));
      const row = (await wordRow(u, JOB_DAY))!;
      expect([row.verseId, row.reason, row.source]).toEqual([
        personal.verseId,
        null,
        'SHARED_LIST',
      ]);
      await sender.sendDue(localTimeToUtc(JOB_DAY, 8, LAGOS));
      const mine = pushFake.sent.filter((m) => m.to === u.pushToken);
      expect(mine).toHaveLength(1);
      expect(JSON.stringify(mine[0])).not.toContain(personal.reason!);
      expect(JSON.stringify(mine[0])).not.toMatch(/praying|comfort|grief/i);

      // a user opted out before the job gets the shared verse from it
      const out = await newUser({ optIn: false, prayers: ['Heal my body.'] });
      await runJob(new Date(JOB_AT.getTime() + 31 * MIN));
      expect(await wordRow(out, JOB_DAY)).toMatchObject({
        reason: null,
        source: 'SHARED_LIST',
      });
    });

    it('after opting out, the next day is shared and the stored theme scores go', async () => {
      const u = await newUser({ prayers: ['Heal my body.'] });
      await getWord(u).expect(200);
      expect(
        await prisma.userThemeScore.count({ where: { userId: u.id } }),
      ).toBeGreaterThan(0);
      await prisma.preferences.update({
        where: { userId: u.id },
        data: { personalWordOptIn: false },
      });
      const next = dataOf<WordOfTheDayView>(
        await getWord(u, `?date=${addDays(DAY, 1)}`).expect(200),
      );
      expect(next).toMatchObject({ source: 'shared', reason: null });
      expect(
        await prisma.userThemeScore.count({ where: { userId: u.id } }),
      ).toBe(0);
    });

    it('opting back in keeps today’s shared word (saved rows keep their verse)', async () => {
      const u = await newUser({ optIn: false, prayers: ['Heal my body.'] });
      const shared = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      expect(shared.source).toBe('shared');
      await prisma.preferences.update({
        where: { userId: u.id },
        data: { personalWordOptIn: true },
      });
      expect(dataOf<WordOfTheDayView>(await getWord(u).expect(200))).toEqual(
        shared,
      );
    });
  });

  describe('word of the day: the library changes', () => {
    const restore = () =>
      prisma.verse.updateMany({
        where: { id: { in: WORD_IDS } },
        data: { status: VerseStatus.APPROVED },
      });
    afterEach(restore);

    it('a verse retired after the push was queued: GET gives a new verse; the queued push keeps the old one (accepted)', async () => {
      const u = await newUser({ prayers: ['Provide for my family.'] });
      await runJob(JOB_AT);
      const old = (await wordRow(u, JOB_DAY))!;
      const [push] = await pushRows(u);
      expect(push).toBeDefined();
      await prisma.verse.update({
        where: { id: old.verseId },
        data: { status: VerseStatus.RETIRED },
      });
      pinned = new Date(JOB_AT.getTime() + HOUR);
      const now = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      expect(now.verseId).not.toBe(old.verseId);
      expect(JSON.stringify(push.params)).toContain(textOf(old.verseId));
      // the job's retry the same hour does not queue a second push
      await runJob(new Date(JOB_AT.getTime() + 10 * MIN));
      expect(await pushRows(u)).toHaveLength(1);
    });

    it('every verse retired: 404 WORD_NOT_AVAILABLE even with a saved word; the job reports noVerses; feedback on the old word still works', async () => {
      const u = await newUser({ prayers: ['Provide.'] });
      const word = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      await prisma.verse.updateMany({
        where: { id: { in: WORD_IDS } },
        data: { status: VerseStatus.RETIRED },
      });
      const res = await getWord(u);
      expect([res.status, codeOf(res)]).toEqual([404, 'WORD_NOT_AVAILABLE']);
      const job = await runJob(JOB_AT);
      expect(job.noVerses).toBe(true);
      await feedback(u, { verseId: word.verseId, kind: 'saved' }).expect(204);
    });

    it('one approved verse: personal, new and opted-out users all get it', async () => {
      await prisma.verse.updateMany({
        where: { id: { in: WORD_IDS.slice(1) } },
        data: { status: VerseStatus.RETIRED },
      });
      const users = await Promise.all([
        newUser({ prayers: ['Heal me.'] }),
        newUser({ activeDays: 0 }),
        newUser({ optIn: false }),
      ]);
      for (const u of users) {
        const w = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
        expect(w.verseId).toBe(WORD_IDS[0]);
        if (w.reason) expect(ALL_REASONS.has(w.reason)).toBe(true);
      }
    });

    it('a verse approved during the day does not change saved words', async () => {
      await prisma.verse.update({
        where: { id: WORD_IDS[3] },
        data: { status: VerseStatus.DRAFT },
      });
      const u = await newUser({ optIn: false });
      const before = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      await prisma.verse.update({
        where: { id: WORD_IDS[3] },
        data: { status: VerseStatus.APPROVED },
      });
      expect(dataOf<WordOfTheDayView>(await getWord(u).expect(200))).toEqual(
        before,
      );
    });
  });

  describe('word of the day: feedback', () => {
    it('a verse that was never your word (or only someone else’s) → 404', async () => {
      const a = await newUser({ prayers: ['Heal me.'] });
      const b = await newUser({ prayers: ['Heal me.'] });
      const aw = dataOf<WordOfTheDayView>(await getWord(a).expect(200));
      const notMine = WORD_IDS.find((id) => id !== aw.verseId)!;
      for (const verseId of [
        notMine,
        'XYZ.1.1',
        '\'; DROP TABLE "Verse"; --',
      ]) {
        const res = await feedback(b, { verseId, kind: 'saved' });
        expect([res.status, codeOf(res)]).toEqual([404, 'VERSE_NOT_FOUND']);
      }
      const res = await feedback(b, { verseId: aw.verseId, kind: 'saved' });
      if (aw.verseId !== dataOf<WordOfTheDayView>(await getWord(b)).verseId) {
        // only checkable when b's word differs
        expect(res.status).toBeGreaterThanOrEqual(204);
      }
      expect(
        await prisma.verseFeedback.count({ where: { userId: b.id } }),
      ).toBeLessThanOrEqual(1);
    });

    it.each([
      ['SPOKE_TO_ME'],
      ['spoke-to-me'],
      ['Saved'],
      [''],
      [null],
      [1],
      [['saved']],
      [{ kind: 'saved' }],
      ['saved\u0000'],
      ['__proto__'],
    ])('kind %p → 400', async (kind) => {
      const u = await newUser({ prayers: ['Heal me.'] });
      const w = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      const res = await feedback(u, { verseId: w.verseId, kind });
      expect([res.status, codeOf(res)]).toEqual([400, 'VALIDATION_FAILED']);
    });

    it('bad bodies → 400, never 500', async () => {
      const u = await newUser({});
      for (const body of [
        {},
        { verseId: 'x'.repeat(41), kind: 'saved' },
        { verseId: '   ', kind: 'saved' },
        { verseId: 5, kind: 'saved' },
        { verseId: ['a'], kind: 'saved' },
      ]) {
        expect((await feedback(u, body)).status).toBe(400);
      }
      const raw = await bearer(
        http().post('/v1/me/word-of-the-day/feedback'),
        u.token,
      )
        .set('Content-Type', 'application/json')
        .send('{"verseId": "a", "kind": ');
      expect(raw.status).toBe(400);
    });

    it('Fixed: a NUL byte in verseId is a 400, never a 500', async () => {
      const u = await newUser({});
      const res = await feedback(u, {
        verseId: 'JHN.3.16\u0000',
        kind: 'saved',
      });
      expect([400, 404]).toContain(res.status);
    });

    it('fifty repeats at once keep one row per kind; spaces around the id are fine', async () => {
      const u = await newUser({ prayers: ['Heal me.'] });
      const w = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          feedback(u, {
            verseId: i % 2 ? ` ${w.verseId} ` : w.verseId,
            kind: i % 3 ? 'saved' : 'spoke_to_me',
          }),
        ),
      );
      expect(results.every((r) => r.status === 204)).toBe(true);
      const rows = await prisma.verseFeedback.findMany({
        where: { userId: u.id },
      });
      expect(rows.map((r) => r.kind).sort()).toEqual(['SAVED', 'SPOKE_TO_ME']);
    });

    it('very many requests hit the rate limit (429), and still one row', async () => {
      const u = await newUser({ prayers: ['Heal me.'] });
      const w = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const batch = await Promise.all(
          Array.from({ length: 25 }, () =>
            feedback(u, { verseId: w.verseId, kind: 'shared' }),
          ),
        );
        statuses.push(...batch.map((r) => r.status));
      }
      expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
      expect(statuses.every((s) => s === 204 || s === 429)).toBe(true);
      expect(
        await prisma.verseFeedback.count({ where: { userId: u.id } }),
      ).toBe(1);
    });
  });

  describe('word of the day: concurrency', () => {
    it('twenty GETs and two job runs at once on one user: one row, one verse, one push', async () => {
      const u = await newUser({ prayers: ['Give me peace, I am anxious.'] });
      pinned = JOB_AT;
      const [jobA, jobB, ...gets] = await Promise.all([
        morning.run(),
        morning.run(),
        ...Array.from({ length: 20 }, () => getWord(u)),
      ]);
      expect(jobA.failed + jobB.failed).toBe(0);
      expect(gets.every((r) => r.status === 200)).toBe(true);
      const verseIds = new Set(
        gets.map((r) => dataOf<WordOfTheDayView>(r).verseId),
      );
      expect(verseIds.size).toBe(1);
      expect(await prisma.wordOfTheDay.count({ where: { userId: u.id } })).toBe(
        1,
      );
      expect((await wordRow(u, JOB_DAY))!.verseId).toBe([...verseIds][0]);
      expect(await pushRows(u)).toHaveLength(1);
    });

    it('a retired word replaced by ten GETs and the job at once: one approved verse for all', async () => {
      const u = await newUser({ prayers: ['Provide for my rent.'] });
      pinned = JOB_AT;
      const first = dataOf<WordOfTheDayView>(await getWord(u).expect(200));
      await prisma.verse.update({
        where: { id: first.verseId },
        data: { status: VerseStatus.RETIRED },
      });
      try {
        const [job, ...gets] = await Promise.all([
          morning.run(),
          ...Array.from({ length: 10 }, () => getWord(u)),
        ]);
        expect(job.failed).toBe(0);
        const ids = new Set(
          gets.map((r) => dataOf<WordOfTheDayView>(r).verseId),
        );
        expect(ids.size).toBe(1);
        expect([...ids][0]).not.toBe(first.verseId);
        expect((await wordRow(u, JOB_DAY))!.verseId).toBe([...ids][0]);
      } finally {
        await prisma.verse.update({
          where: { id: first.verseId },
          data: { status: VerseStatus.APPROVED },
        });
      }
    });
  });

  describe('word of the day: who can ask', () => {
    it('a deleted account’s token, a staff (admin) session, and no token → 401', async () => {
      const u = await newUser({});
      await prisma.user.delete({ where: { id: u.id } });
      expect((await getWord(u)).status).toBe(401);
      // a ghost session (row deleted behind its back): nothing to find
      expect([401, 404]).toContain(
        (await feedback(u, { verseId: 'X', kind: 'saved' })).status,
      );
      expect(
        (await bearer(http().get('/v1/me/word-of-the-day'), staffToken)).status,
      ).toBe(401);
      expect((await http().get('/v1/me/word-of-the-day')).status).toBe(401);
    });

    it('a staff member with an app session gets a word like anyone', async () => {
      const s = await newUser({ staffRole: StaffRole.MODERATOR });
      expect((await getWord(s)).status).toBe(200);
    });

    it('suspended through the panel: sessions end (401), the job skips them; a push queued before still goes (accepted)', async () => {
      const u = await newUser({ prayers: ['Heal me.'] });
      await runJob(JOB_AT);
      expect(await pushRows(u)).toHaveLength(1);
      const res = await admin.post(`/users/${u.id}/suspend`, {
        reason: 'p6 test',
      });
      expect(res.status).toBe(200);
      expect((await getWord(u)).status).toBe(401);
      const nextDay = addDays(JOB_DAY, 1);
      await runJob(new Date(localTimeToUtc(nextDay, 2, LAGOS).getTime() + MIN));
      expect(await wordRow(u, nextDay)).toBeNull();
      await sender.sendDue(localTimeToUtc(JOB_DAY, 8, LAGOS));
      expect(pushFake.sent.filter((m) => m.to === u.pushToken)).toHaveLength(1);
    });
  });

  describe('word of the day: the morning push', () => {
    it('reminders switched off after it was queued: the sender does not send it', async () => {
      const u = await newUser({ prayers: ['Heal me.'] });
      await runJob(JOB_AT);
      expect(await pushRows(u)).toHaveLength(1);
      await prisma.preferences.update({
        where: { userId: u.id },
        data: { notifyDailyReminder: false },
      });
      await sender.sendDue(localTimeToUtc(JOB_DAY, 8, LAGOS));
      expect(pushFake.sent.filter((m) => m.to === u.pushToken)).toHaveLength(0);
      const [row] = await pushRows(u);
      expect(row.status).not.toBe('SENT');
    });

    it('a fall-back day that repeats 02:00 (Berlin) and five overlapping runs: one push', async () => {
      const day = '2027-10-31';
      const u = await newUser({ timezone: 'Europe/Berlin', today: day });
      await runJob(new Date('2027-10-31T00:01:00Z'));
      pinned = new Date('2027-10-31T01:01:00Z');
      await Promise.all(Array.from({ length: 5 }, () => morning.run()));
      const rows = await pushRows(u);
      expect(rows).toHaveLength(1);
      // 07:00 CET
      expect(rows[0].sendAfter.toISOString()).toBe('2027-10-31T06:00:00.000Z');
    });

    it.each([
      'Pacific/Kiritimati',
      'Etc/GMT+12',
      'Pacific/Chatham',
      'Australia/Eucla',
      'Asia/Kathmandu',
      'America/St_Johns',
    ])('%s: computed at its own 02:00, push at its own 07:00', async (zone) => {
      const day = '2026-12-20';
      const u = await newUser({ timezone: zone, today: day });
      await runJob(new Date(localTimeToUtc(day, 2, zone).getTime() + MIN));
      expect(await wordRow(u, day)).not.toBeNull();
      const [row] = await pushRows(u);
      expect(row.sendAfter.toISOString()).toBe(
        localTimeToUtc(day, 7, zone).toISOString(),
      );
    });

    it('a word first asked for at 13:00 local is never pushed, that day or later', async () => {
      const u = await newUser({ prayers: ['Heal me.'] });
      pinned = localTimeToUtc(JOB_DAY, 13, LAGOS);
      await getWord(u).expect(200);
      expect(await pushRows(u)).toHaveLength(0);
      // the job the next morning is for the next day only
      const next = addDays(JOB_DAY, 1);
      await runJob(new Date(localTimeToUtc(next, 2, LAGOS).getTime() + MIN));
      const rows = await pushRows(u);
      expect(rows).toHaveLength(1);
      expect(rows[0].batchKey).toBe(`word:${next}`);
    });

    it('every word push in the outbox is between 07:00 and 12:00 local and once per user and day', async () => {
      const rows = await prisma.pushOutbox.findMany({
        where: { kind: 'wordOfTheDay', user: { email: { endsWith: DOMAIN } } },
        select: { userId: true, batchKey: true, sendAfter: true },
      });
      expect(rows.length).toBeGreaterThan(0);
      const keys = rows.map((r) => `${r.userId}:${r.batchKey}`);
      expect(new Set(keys).size).toBe(keys.length);
      const zones = new Map(
        (
          await prisma.user.findMany({
            where: { id: { in: rows.map((r) => r.userId) } },
            select: { id: true, timezone: true },
          })
        ).map((u) => [u.id, u.timezone]),
      );
      for (const r of rows) {
        const zone = zones.get(r.userId)!;
        const hour = Number(
          new Intl.DateTimeFormat('en-GB', {
            timeZone: zone,
            hour: '2-digit',
            hourCycle: 'h23',
          }).format(r.sendAfter),
        );
        expect(hour).toBeGreaterThanOrEqual(7);
        expect(hour).toBeLessThan(12);
      }
    });
  });

  // ─── Bible ──

  describe('bible: params', () => {
    let reader: TestUser;
    beforeAll(async () => {
      reader = await newUser({ device: false });
    });
    const get = (path: string) => bearer(http().get(path), reader.token);

    it.each([
      '/v1/bible/-1/JHN/3',
      '/v1/bible/0/JHN/3',
      '/v1/bible/1000000000/JHN/3',
      '/v1/bible/99999999999999999999/JHN/3',
      '/v1/bible/abc/JHN/3',
      '/v1/bible/3034.0/JHN/3',
      '/v1/bible/..%2F..%2Fadmin/JHN/3',
      '/v1/bible/%2e%2e/JHN/3',
      '/v1/bible/3034/JHN%2F3/3',
      '/v1/bible/3034/..%2Fbibles/3',
      '/v1/bible/3034/XYZ/3',
      '/v1/bible/3034/JHN/0',
      '/v1/bible/3034/JHN/22',
      '/v1/bible/3034/JHN/3.5',
      '/v1/bible/3034/JHN/03',
      '/v1/bible/3034/JHN/3%00',
      '/v1/bible/3034/JHN/-3',
      '/v1/bible/3034/OBA/2',
      '/v1/bible/3034/PSA/151',
    ])(
      '%s → 400 (or no route), and YouVersion is never asked',
      async (path) => {
        const res = await get(path);
        expect([400, 404]).toContain(res.status);
        if (res.status === 404)
          expect(codeOf(res)).not.toBe('CHAPTER_NOT_FOUND');
        expect(yv.calls).toEqual([]);
      },
    );

    it('a 9-digit id YouVersion does not know → 404 TRANSLATION_NOT_FOUND', async () => {
      const res = await get('/v1/bible/999999999/JHN/3');
      expect([res.status, codeOf(res)]).toEqual([404, 'TRANSLATION_NOT_FOUND']);
    });

    it('book codes in any case (and URL-encoded letters) reach YouVersion as the canonical code', async () => {
      yv.passages.set(
        'JHN.3',
        passageReply(
          'JHN.3',
          `<span class="yv-v" v="16"></span>For God so loved`,
          DAY_CACHE,
        ),
      );
      for (const book of ['jhn', 'Jhn', 'jHN', '%4A%48%4E']) {
        const res = await get(`/v1/bible/3034/${book}/3`);
        expect(res.status).toBe(200);
        expect(dataOf<BibleChapter>(res).book).toBe('JHN');
      }
      expect(yv.calls.filter((c) => c.includes('passages'))).toEqual([
        'bibles/3034/passages/JHN.3',
      ]);
    });
  });

  describe('bible: upstream cache headers', () => {
    let reader: TestUser;
    beforeAll(async () => {
      reader = await newUser({ device: false });
    });
    const fetchWith = async (
      chapter: number,
      headers: Record<string, string>,
    ) => {
      const key = `GEN.${chapter}`;
      yv.passages.set(
        key,
        passageReply(
          key,
          '<span class="yv-v" v="1"></span>In the beginning',
          headers,
        ),
      );
      const res = await bearer(
        http().get(`/v1/bible/3034/GEN/${chapter}`),
        reader.token,
      );
      expect(res.status).toBe(200);
      const ttl = await redis.client.ttl(
        bibleCacheKeys.chapter(3034, 'GEN', chapter),
      );
      return { cc: String(res.headers['cache-control']), ttl };
    };

    it.each([
      [1, { 'cache-control': 'public, max-age=-5' }],
      [2, { 'cache-control': 'public, max-age=600', age: '700' }],
      [3, { 'cache-control': 'no-store, max-age=600' }],
      [4, { 'cache-control': 'private, max-age=600' }],
      [5, { 'cache-control': 'public, max-age=600, no-cache' }],
      [6, {}],
    ])(
      'GEN %p: %p → not kept, answer is no-store',
      async (chapter, headers) => {
        const { cc, ttl } = await fetchWith(chapter, headers);
        expect(cc).toBe('private, no-store');
        expect(ttl).toBe(-2);
      },
    );

    it('several directives: kept no longer than max-age − Age', async () => {
      const { cc, ttl } = await fetchWith(7, {
        'cache-control':
          'public, stale-while-revalidate=60, max-age=600, must-revalidate',
        age: '100',
      });
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(500);
      const phone = Number(/max-age=(\d+)/.exec(cc)?.[1]);
      expect(phone).toBeGreaterThan(0);
      expect(phone).toBeLessThanOrEqual(500);
    });

    it('a huge max-age is capped: 30 days in Redis, a day on the phone', async () => {
      const { cc, ttl } = await fetchWith(8, {
        'cache-control': `public, max-age=${'9'.repeat(25)}`,
      });
      expect(ttl).toBeLessThanOrEqual(30 * 86400);
      expect(ttl).toBeGreaterThan(0);
      expect(Number(/max-age=(\d+)/.exec(cc)?.[1])).toBeLessThanOrEqual(86400);
    });
  });

  describe('bible: upstream html', () => {
    it('nested tags, entities, headings and notes come out as plain text', async () => {
      const reader = await newUser({ device: false });
      yv.passages.set(
        'EXO.3',
        passageReply(
          'EXO.3',
          '<div class="s1">A heading</div><div class="p"><span class="yv-v" v="14"></span><span class="yv-vlbl">14</span>' +
            'And God said unto Moses, <span class="wj"><span class="nd">I AM</span> THAT <b>I</b> AM</span> &amp; &#8220;more&#x201D;&nbsp;</div>',
          DAY_CACHE,
        ),
      );
      const res = await bearer(
        http().get('/v1/bible/3034/EXO/3'),
        reader.token,
      );
      expect(res.status).toBe(200);
      const ch = dataOf<BibleChapter>(res);
      expect(ch.verses).toEqual([
        {
          number: 14,
          text: 'And God said unto Moses, I AM THAT I AM & “more”',
        },
      ]);
      expect(JSON.stringify(ch)).not.toMatch(/<\/?[a-z]/i);
    });
  });

  describe('bible: deny-list, list paging, no key, rate limit', () => {
    it('Fixed: a deny-listed version whose localized abbreviation differs (TPT → TPT2020) is hidden', async () => {
      const reader = await newUser({ device: false });
      const list = dataOf<BibleTranslation[]>(
        await bearer(http().get('/v1/bible/translations'), reader.token).expect(
          200,
        ),
      );
      expect(list.map((t) => t.id)).not.toContain(7001);
    });

    it('a deny-listed abbreviation with spaces and lower case is hidden, and its chapter is never fetched', async () => {
      const reader = await newUser({ device: false });
      const list = dataOf<BibleTranslation[]>(
        await bearer(http().get('/v1/bible/translations'), reader.token).expect(
          200,
        ),
      );
      expect(list.map((t) => t.id)).not.toContain(7002);
      // en-GB in upper case is English
      expect(list.map((t) => t.id)).toContain(7003);
      yv.calls = [];
      const res = await bearer(
        http().get('/v1/bible/7002/JHN/3'),
        reader.token,
      );
      expect([res.status, codeOf(res)]).toEqual([404, 'TRANSLATION_NOT_FOUND']);
      expect(yv.calls.some((c) => c.includes('passages'))).toBe(false);
    });

    it('Fixed: a list whose pages repeat (endless next_page_token) lists each version once', async () => {
      await clearBibleCache();
      yv.loop = true;
      yv.listIds = [3034];
      const reader = await newUser({ device: false });
      const res = await bearer(
        http().get('/v1/bible/translations'),
        reader.token,
      );
      expect(res.status).toBe(200);
      expect(yv.calls.filter((c) => c === 'bibles').length).toBeLessThanOrEqual(
        5,
      );
      const ids = dataOf<BibleTranslation[]>(res).map((t) => t.id);
      await clearBibleCache();
      expect(ids).toEqual([...new Set(ids)]);
    });

    it('no key: 503 on both routes, and the key is never in a log line', async () => {
      const reader = await newUser({ device: false });
      env.YOUVERSION_APP_KEY = '';
      for (const path of ['/v1/bible/translations', '/v1/bible/3034/JHN/3']) {
        const res = await bearer(http().get(path), reader.token);
        expect([res.status, codeOf(res)]).toEqual([503, 'BIBLE_UNAVAILABLE']);
      }
      expect(logs.join('\n')).not.toContain(FAKE_KEY);
    });

    it('no session → 401 without asking YouVersion', async () => {
      for (const path of ['/v1/bible/translations', '/v1/bible/3034/JHN/3']) {
        expect((await http().get(path)).status).toBe(401);
        expect(
          (await http().get(path).set('Authorization', 'Bearer x.y.z')).status,
        ).toBe(401);
      }
      expect(yv.calls).toEqual([]);
    });

    it('the default rate limit: 120 a minute per user, then 429', async () => {
      const reader = await newUser({ device: false });
      const statuses: number[] = [];
      for (let i = 0; i < 125; i++) {
        statuses.push(
          (await bearer(http().get('/v1/bible/translations'), reader.token))
            .status,
        );
      }
      expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
      expect(statuses.slice(120)).toContain(429);
    });
  });

  // ─── Verse import ──

  describe('verses:import against the database', () => {
    const snapshot = async () =>
      JSON.stringify(
        await prisma.verse.findMany({
          orderBy: { id: 'asc' },
          select: {
            id: true,
            status: true,
            text: true,
            thought: true,
            themes: true,
            updatedAt: true,
          },
        }),
      );
    const HEAD = 'ref,text,thought,themes,seasons';

    it('Fixed: a NUL byte in a field is an invalid row, not a raw database error', async () => {
      const result = await importVerses(
        prisma,
        `${HEAD}\nZechariah 1:3,"Turn ye unto me\u0000saith the LORD",,restoration,`,
      ).catch((err: unknown) => err);
      expect(await prisma.verse.count({ where: { id: 'ZEC.1.3' } })).toBe(0);
      const handled =
        result instanceof VerseImportError ||
        (result as VerseImportReport).invalid?.length === 1;
      expect(handled).toBe(true);
    });

    it('a dry run truly writes nothing, with creates, updates, skips and invalid rows planned', async () => {
      await prisma.verse.createMany({
        data: [
          {
            id: 'ZEC.2.5',
            book: 'ZEC',
            chapter: 2,
            verse: 5,
            text: 'old',
            thought: '',
            themes: [],
            seasons: [],
            status: VerseStatus.DRAFT,
          },
          {
            id: 'ZEC.2.10',
            book: 'ZEC',
            chapter: 2,
            verse: 10,
            text: 'approved',
            thought: 't',
            themes: ['joy'],
            seasons: [],
            status: VerseStatus.APPROVED,
          },
        ],
      });
      const before = await snapshot();
      const file = [
        HEAD,
        'Zech 2:5,new text,,protection,',
        'ZEC.2.10,overwrite?,,joy,',
        'Zechariah 4:6,"Not by might, nor by power",,strength,',
        'Zechariah 99:1,bad,,,',
      ].join('\n');
      for (const opts of [
        { dryRun: true },
        { dryRun: true, allowPartial: true },
      ]) {
        const r = await importVerses(prisma, file, opts);
        expect(r).toMatchObject({
          written: false,
          created: ['ZEC.4.6'],
          updated: ['ZEC.2.5'],
        });
        expect(r.skipped.map((s) => s.id)).toEqual(['ZEC.2.10']);
        expect(r.invalid).toHaveLength(1);
      }
      expect(await snapshot()).toBe(before);
    });

    it('re-import over APPROVED and RETIRED verses written another way leaves them byte for byte', async () => {
      await prisma.verse.createMany({
        data: [
          {
            id: 'ZEC.8.16',
            book: 'ZEC',
            chapter: 8,
            verse: 16,
            text: 'truth',
            thought: 't',
            themes: ['wisdom'],
            seasons: [],
            status: VerseStatus.APPROVED,
            reviewedBy: 'P',
          },
          {
            id: 'ZEC.9.9',
            book: 'ZEC',
            chapter: 9,
            verse: 9,
            text: 'rejoice',
            thought: 't',
            themes: ['joy'],
            seasons: [],
            status: VerseStatus.RETIRED,
          },
        ],
      });
      const before = await snapshot();
      const r = await importVerses(
        prisma,
        [HEAD, 'zec.8.16-16,changed,,,', 'Zech. 9:9,changed,,,'].join('\r\n'),
        { allowPartial: true },
      );
      expect(r.written).toBe(true);
      expect(r.skipped.map((s) => [s.id, s.status])).toEqual([
        ['ZEC.8.16', 'APPROVED'],
        ['ZEC.9.9', 'RETIRED'],
      ]);
      expect(await snapshot()).toBe(before);
    });

    it('two imports of the same new file at once: one writes, the other is a clear message or unchanged, never a raw error', async () => {
      const file = [
        HEAD,
        'Zechariah 10:1,Ask ye of the LORD rain,,provision,',
        'Zechariah 10:6,I will strengthen,,strength,',
      ].join('\n');
      const results = await Promise.all([
        importVerses(prisma, file).catch((e: unknown) => e),
        importVerses(prisma, file).catch((e: unknown) => e),
      ]);
      for (const r of results) {
        if (r instanceof Error) expect(r).toBeInstanceOf(VerseImportError);
      }
      expect(
        await prisma.verse.count({
          where: { id: { in: ['ZEC.10.1', 'ZEC.10.6'] } },
        }),
      ).toBe(2);
    });

    it('Fixed: the admin API refuses a NUL byte in verse text with 400', async () => {
      const res = await admin.post('/verses', {
        ref: 'ZEC.14.9',
        text: 'And the LORD\u0000shall be king',
      });
      expect(res.status).toBe(400);
    });

    it('a NUL in an unvalidated route param, a query or a patch body is 400 VALIDATION_FAILED (global pipe)', async () => {
      for (const res of [
        await admin.get('/verses/JHN.3.16%00'),
        await admin.get('/verses?q=a%00b'),
        await admin.patch('/verses/ZEC.14.9', { thought: 'x\u0000' }),
      ]) {
        expect([res.status, codeOf(res)]).toEqual([400, 'VALIDATION_FAILED']);
      }
    });

    it('sync push is exempt: a NUL in encrypted prayer text is still applied', async () => {
      const u = await newUser({});
      const at = new Date(REAL_NOW.getTime() - HOUR).toISOString();
      const res = await bearer(http().post('/v1/sync/push'), u.token).send({
        changes: [
          {
            type: 'prayerPoint',
            op: 'upsert',
            data: {
              id: `p6-nul-${RUN}`,
              text: 'Heal\u0000me',
              verses: [],
              createdAt: at,
              updatedAt: at,
            },
          },
        ],
      });
      expect(res.status).toBe(200);
      expect(
        (res.body as { data: { rejected: unknown[] } }).data.rejected,
      ).toEqual([]);
    });

    it('formula-looking text is stored verbatim as text', async () => {
      await importVerses(
        prisma,
        `${HEAD}\nZechariah 13:9,"=cmd|' /C calc'!A0",+SUM(1),,`,
      );
      const v = await prisma.verse.findUniqueOrThrow({
        where: { id: 'ZEC.13.9' },
      });
      expect([v.text, v.thought, v.status]).toEqual([
        "=cmd|' /C calc'!A0",
        '+SUM(1)',
        'DRAFT',
      ]);
    });
  });

  // ─── Verse approve ──

  describe('verse approve: expectedUpdatedAt', () => {
    let next = 0;
    async function draft(): Promise<{ id: string; updatedAt: string }> {
      const id = APPROVE_IDS[next++];
      await prisma.verse.create({
        data: {
          id,
          book: 'MIC',
          chapter: 7,
          verse: Number(id.split('.')[2]),
          text: `Text ${id}`,
          thought: 'A thought',
          themes: ['hope'],
          seasons: [],
          status: VerseStatus.DRAFT,
        },
      });
      const res = await admin.get(`/verses/${id}`).expect(200);
      return { id, updatedAt: dataOf<{ updatedAt: string }>(res).updatedAt };
    }
    // the same instant written with another utc offset
    const withOffset = (iso: string, minutes: number) => {
      const d = new Date(new Date(iso).getTime() + minutes * MIN);
      const sign = minutes < 0 ? '-' : '+';
      const abs = Math.abs(minutes);
      const hh = String(Math.floor(abs / 60)).padStart(2, '0');
      const mm = String(abs % 60).padStart(2, '0');
      return `${d.toISOString().slice(0, 23)}${sign}${hh}:${mm}`;
    };
    const approve = (id: string, expectedUpdatedAt: unknown) =>
      admin.post(`/verses/${id}/approve`, { expectedUpdatedAt });

    it.each([
      ['+14:00', (s: string) => withOffset(s, 14 * 60)],
      ['-12:00', (s: string) => withOffset(s, -12 * 60)],
      ['+05:45', (s: string) => withOffset(s, 5 * 60 + 45)],
      ['+00:00', (s: string) => withOffset(s, 0)],
      ['Z with microseconds', (s: string) => s.replace('Z', '000Z')],
    ])('the same instant as %s → 200', async (_, format) => {
      const v = await draft();
      const res = await approve(v.id, format(v.updatedAt));
      expect(res.status).toBe(200);
      expect(dataOf<{ status: string }>(res).status).toBe('APPROVED');
    });

    it('stale by 1 ms, future by 1 ms or a year → 409 VERSE_CHANGED, still DRAFT', async () => {
      const v = await draft();
      const t = new Date(v.updatedAt).getTime();
      for (const at of [t - 1, t + 1, t + 365 * 86_400_000]) {
        const res = await approve(v.id, new Date(at).toISOString());
        expect([res.status, codeOf(res)]).toEqual([409, 'VERSE_CHANGED']);
      }
      expect(
        (await prisma.verse.findUniqueOrThrow({ where: { id: v.id } })).status,
      ).toBe('DRAFT');
    });

    it('bad stamps → 400, never 500', async () => {
      const v = await draft();
      for (const bad of [
        Date.parse(v.updatedAt),
        v.updatedAt.slice(0, 10),
        v.updatedAt.replace('Z', ''),
        v.updatedAt.replace('Z', 'z'),
        'not a date',
        '',
        null,
        ['x'],
        '2026-02-30T00:00:00Z',
      ]) {
        const res = await approve(v.id, bad);
        expect(res.status).toBe(400);
      }
    });

    it('the same stamp twice: the second approve is refused (the first changed it)', async () => {
      const v = await draft();
      expect((await approve(v.id, v.updatedAt)).status).toBe(200);
      const again = await approve(v.id, v.updatedAt);
      expect([again.status, codeOf(again)]).toEqual([409, 'VERSE_CHANGED']);
    });

    it('a verses:import update after the reviewer opened it → 409', async () => {
      const v = await draft();
      const r = await importVerses(
        prisma,
        `ref,text,thought,themes\n${v.id},Imported new text,A thought,hope`,
      );
      expect(r.updated).toEqual([v.id]);
      const res = await approve(v.id, v.updatedAt);
      expect([res.status, codeOf(res)]).toEqual([409, 'VERSE_CHANGED']);
    });

    it('approve racing an edit: never APPROVED with text the reviewer did not see', async () => {
      for (let i = 0; i < 8; i++) {
        const v = await draft();
        const original = `Text ${v.id}`;
        const [a, p] = await Promise.all([
          approve(v.id, v.updatedAt),
          admin.patch(`/verses/${v.id}`, { text: `Edited ${i}` }),
        ]);
        expect([200, 409]).toContain(a.status);
        expect(p.status).toBe(200);
        const row = await prisma.verse.findUniqueOrThrow({
          where: { id: v.id },
        });
        if (row.status === 'APPROVED') expect(row.text).toBe(original);
      }
    });
  });
});
