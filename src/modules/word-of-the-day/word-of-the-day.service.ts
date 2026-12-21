import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import {
  addDays,
  DEFAULT_TIMEZONE,
  daysBetween,
  type LocalDate,
  localDateFromDb,
  localDateToDb,
  localToday,
  normalizeTimeZone,
} from '../../common/utils/dates';
import {
  Prisma,
  type VerseFeedbackKind,
  VerseStatus,
} from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type {
  WordFeedbackKind,
  WordOfTheDayView,
} from '../../types/word-of-the-day.types';
import { DEFAULT_PLAN } from '../sync/sync.service';
import { doneByDay } from '../sync/streak';
import { verseRefName } from '../sync/verse-refs';
import { computeWord, MIN_ACTIVE_DAYS, type WordInput } from './compute-word';
import { REPEAT_HALF_DAYS } from './scorer';
import type { ThemeProfile } from './theme-profile';

// the job's and the api's "now"; tests pin it
export const WORD_CLOCK = Symbol('WORD_CLOCK');
export type WordClock = () => Date;
export const systemWordClock: WordClock = () => new Date();

// how far back signals are read; older ones have decayed to almost nothing
export const SIGNAL_LOOKBACK_DAYS = 120;
// a reading position older than this isn't "what they're reading"
export const READING_RECENT_DAYS = 14;
// the app may ask for yesterday, today or tomorrow
export const DATE_RANGE_DAYS = 1;
// streak history read for milestones (the largest is 100)
const STREAK_LOOKBACK_DAYS = 110;
const DAY_MS = 86_400_000;

// an approved library verse, as the scorer and the view need it
export interface LibraryVerse {
  id: string;
  book: string;
  chapter: number;
  verse: number;
  verseEnd: number | null;
  text: string;
  thought: string;
  themes: string[];
  seasons: string[];
}

export interface SavedWord {
  userId: string;
  date: LocalDate;
  reason: string | null;
  source: 'PERSONAL' | 'SHARED_LIST';
  pushQueuedAt: Date | null;
  verse: LibraryVerse & { status: VerseStatus };
}

// the user's zone and today
export interface UserDay {
  zone: string;
  today: LocalDate;
}

const FEEDBACK_KIND: Readonly<Record<WordFeedbackKind, VerseFeedbackKind>> = {
  spoke_to_me: 'SPOKE_TO_ME',
  saved: 'SAVED',
  shared: 'SHARED',
  skipped: 'SKIPPED',
};

const VERSE_SELECT = {
  id: true,
  book: true,
  chapter: true,
  verse: true,
  verseEnd: true,
  text: true,
  thought: true,
  themes: true,
  seasons: true,
} as const;

// approved verses kept in memory at most this long per process (and only while unchanged)
export const APPROVED_VERSE_CACHE_MS = 60_000;
let verseCache:
  | { verses: Promise<LibraryVerse[]>; expiresAt: number; fingerprint: string }
  | undefined;

// forget the cached verse list (admin create / edit / approve / retire in this process)
export function invalidateApprovedVerseCache(): void {
  verseCache = undefined;
}

// computes, saves and reads words of the day; never reads private text
@Injectable()
export class WordOfTheDayService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(WORD_CLOCK) private readonly clock: WordClock,
  ) {}

  // GET: the saved word, computed and saved first if missing
  async get(userId: string, date?: LocalDate): Promise<WordOfTheDayView> {
    const now = this.clock();
    const { today } = await this.userDay(userId, now);
    const day = date ?? today;
    if (Math.abs(daysBetween(today, day)) > DATE_RANGE_DAYS) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        ERROR.WORD_DATE_OUT_OF_RANGE,
      );
    }
    const word = await this.ensure(userId, day, { today, now });
    if (!word) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.WORD_NOT_AVAILABLE);
    }
    return toView(word);
  }

  // feedback on a verse that was one of the user's words; a repeat refreshes its time
  async feedback(
    userId: string,
    verseId: string,
    kind: WordFeedbackKind,
  ): Promise<void> {
    const shown = await this.prisma.wordOfTheDay.findFirst({
      where: { userId, verseId },
      select: { verseId: true },
    });
    if (!shown) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.VERSE_NOT_FOUND);
    }
    const now = this.clock();
    const k = FEEDBACK_KIND[kind];
    await this.prisma.$executeRaw`
      INSERT INTO "VerseFeedback" (id, "userId", "verseId", kind, "createdAt")
      VALUES (gen_random_uuid(), ${userId}, ${verseId}, ${k}::"VerseFeedbackKind", ${now})
      ON CONFLICT ("userId", "verseId", kind) DO UPDATE SET "createdAt" = EXCLUDED."createdAt"`;
  }

  // the user's zone (unknown → lagos) and today
  async userDay(userId: string, now: Date): Promise<UserDay> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    if (!user) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.ACCOUNT_NOT_FOUND);
    }
    const zone = normalizeTimeZone(user.timezone) ?? DEFAULT_TIMEZONE;
    return { zone, today: localToday(zone, now) };
  }

  // on-request word: cached list, reused while count + newest updatedAt of approved verses match
  async cachedApprovedVerses(): Promise<LibraryVerse[]> {
    const now = Date.now();
    // one small aggregate instead of loading and mapping the whole library
    const fingerprint = await this.approvedFingerprint();
    if (
      verseCache &&
      verseCache.expiresAt > now &&
      verseCache.fingerprint === fingerprint
    ) {
      return verseCache.verses;
    }
    const verses = this.approvedVerses();
    const entry = {
      verses,
      expiresAt: now + APPROVED_VERSE_CACHE_MS,
      fingerprint,
    };
    verseCache = entry;
    // a failed load is never kept
    verses.catch(() => {
      if (verseCache === entry) verseCache = undefined;
    });
    return verses;
  }

  // changes when a verse is approved, retired, edited or deleted, in any process
  private async approvedFingerprint(): Promise<string> {
    const agg = await this.prisma.verse.aggregate({
      where: { status: VerseStatus.APPROVED },
      _count: { _all: true },
      _max: { updatedAt: true },
    });
    return `${agg._count._all}:${agg._max.updatedAt?.getTime() ?? 0}`;
  }

  // every approved verse (the job loads it once per run)
  approvedVerses(): Promise<LibraryVerse[]> {
    return this.prisma.verse.findMany({
      where: { status: VerseStatus.APPROVED },
      select: VERSE_SELECT,
      orderBy: { id: 'asc' },
    });
  }

  // saved word for the day; computed and saved when missing or its verse is no longer approved
  async ensure(
    userId: string,
    date: LocalDate,
    opts: { today: LocalDate; now: Date; verses?: readonly LibraryVerse[] },
  ): Promise<SavedWord | null> {
    const existing = await this.read(userId, date);
    if (existing?.verse.status === VerseStatus.APPROVED) {
      if (existing.source !== 'PERSONAL') return existing;
      if (await this.optedIn(userId)) return existing;
      // opted out: today and earlier keep the verse but lose the reason
      if (date <= opts.today) return this.unpersonalise(existing);
      // opted out: a future personal word is picked again (shared list)
    }

    const verses = opts.verses ?? (await this.cachedApprovedVerses());
    if (!verses.length) return null;
    const input = await this.loadInput(userId, date, opts.today, opts.now);
    const choice = computeWord({ ...input, verses });
    if (!choice) return null;

    if (choice.profile) await this.storeProfile(userId, choice.profile);
    else if (!input.optedIn) {
      await this.prisma.userThemeScore.deleteMany({ where: { userId } });
    }

    const data = {
      verseId: choice.verseId,
      reason: choice.reason,
      source: choice.source,
      signals: choice.signals as Prisma.InputJsonValue,
    };
    if (existing) {
      // only replaces the row it read, so a racing request keeps the first replacement
      await this.prisma.wordOfTheDay.updateMany({
        where: {
          userId,
          localDate: localDateToDb(date),
          verseId: existing.verse.id,
        },
        data: { ...data, createdAt: opts.now },
      });
    } else {
      await this.prisma.wordOfTheDay.createMany({
        data: [{ ...data, userId, localDate: localDateToDb(date) }],
        skipDuplicates: true,
      });
    }
    return this.read(userId, date);
  }

  private async optedIn(userId: string): Promise<boolean> {
    const prefs = await this.prisma.preferences.findUnique({
      where: { userId },
      select: { personalWordOptIn: true },
    });
    return prefs?.personalWordOptIn ?? true;
  }

  // a personal word kept for an opted-out user: reason and signals dropped, scores deleted
  private async unpersonalise(word: SavedWord): Promise<SavedWord> {
    await this.prisma.$transaction([
      this.prisma.wordOfTheDay.updateMany({
        where: {
          userId: word.userId,
          localDate: localDateToDb(word.date),
          verseId: word.verse.id,
          source: 'PERSONAL',
        },
        data: {
          reason: null,
          source: 'SHARED_LIST',
          signals: { shared: 'optedOut', keptVerse: true },
        },
      }),
      this.prisma.userThemeScore.deleteMany({ where: { userId: word.userId } }),
    ]);
    const now = (await this.read(word.userId, word.date)) ?? word;
    return { ...now, reason: null, source: 'SHARED_LIST' };
  }

  // one saved word with its verse
  async read(userId: string, date: LocalDate): Promise<SavedWord | null> {
    const row = await this.prisma.wordOfTheDay.findUnique({
      where: { userId_localDate: { userId, localDate: localDateToDb(date) } },
      select: {
        userId: true,
        localDate: true,
        reason: true,
        source: true,
        pushQueuedAt: true,
        verse: { select: { ...VERSE_SELECT, status: true } },
      },
    });
    if (!row) return null;
    return {
      userId: row.userId,
      date: localDateFromDb(row.localDate),
      reason: row.reason,
      source: row.source,
      pushQueuedAt: row.pushQueuedAt,
      verse: row.verse,
    };
  }

  // stored profile (top theme = 1); themes no longer in it are removed
  private async storeProfile(
    userId: string,
    profile: ThemeProfile,
  ): Promise<void> {
    const entries = Object.entries(profile.scores);
    const themes = entries.map(([t]) => t);
    const scores = entries.map(([, s]) => s);
    await this.prisma.$transaction([
      this.prisma.$executeRaw`
        INSERT INTO "UserThemeScore" ("userId", theme, score, "updatedAt")
        SELECT ${userId}, t.theme, t.score, now()
        FROM unnest(${themes}::text[], ${scores}::float8[]) AS t(theme, score)
        ON CONFLICT ("userId", theme)
        DO UPDATE SET score = EXCLUDED.score, "updatedAt" = EXCLUDED."updatedAt"`,
      this.prisma.$executeRaw`
        DELETE FROM "UserThemeScore"
        WHERE "userId" = ${userId} AND NOT (theme = ANY(${themes}::text[]))`,
    ]);
  }

  // everything computeWord needs except the verses; themes and dates only
  private async loadInput(
    userId: string,
    date: LocalDate,
    today: LocalDate,
    now: Date,
  ): Promise<Omit<WordInput, 'verses'>> {
    const since = new Date(now.getTime() - SIGNAL_LOOKBACK_DAYS * DAY_MS);
    const readingSince = new Date(now.getTime() - READING_RECENT_DAYS * DAY_MS);
    const streakFrom = localDateToDb(addDays(date, -STREAK_LOOKBACK_DAYS));
    const db = this.prisma;
    const [
      prefs,
      activeCount,
      points,
      sermons,
      reads,
      feedback,
      memberships,
      position,
      ticks,
      graces,
      words,
    ] = await Promise.all([
      db.preferences.findUnique({
        where: { userId },
        select: { personalWordOptIn: true, tracks: true },
      }),
      db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM (
          SELECT DISTINCT "localDate" FROM "DayTrack" WHERE "userId" = ${userId} LIMIT ${MIN_ACTIVE_DAYS}
        ) d`,
      db.prayerPoint.findMany({
        where: {
          userId,
          deletedAt: null,
          OR: [
            { createdAt: { gte: since } },
            { answeredAt: { gte: since } },
            { answeredAt: null },
          ],
        },
        select: { themes: true, createdAt: true, answeredAt: true },
        orderBy: { createdAt: 'desc' },
        take: 1000,
      }),
      db.sermonProgress.findMany({
        where: { userId, watchedAt: { gte: since } },
        select: { watchedAt: true, sermon: { select: { topic: true } } },
      }),
      db.chapterRead.findMany({
        where: { userId, lastReadAt: { gte: since } },
        select: { book: true, firstReadAt: true, lastReadAt: true },
        orderBy: { lastReadAt: 'desc' },
        take: 2000,
      }),
      db.verseFeedback.findMany({
        where: { userId, createdAt: { gte: since } },
        select: {
          kind: true,
          createdAt: true,
          verse: { select: { themes: true } },
        },
      }),
      db.circleMember.findMany({
        where: {
          userId,
          leftAt: null,
          circle: { deletedAt: null, challengeId: { not: null } },
        },
        select: {
          circle: {
            select: {
              challengeId: true,
              challengeStartOn: true,
              challenge: { select: { days: true } },
            },
          },
        },
      }),
      db.biblePosition.findUnique({
        where: { userId },
        select: { book: true, updatedAt: true },
      }),
      db.dayTrack.findMany({
        where: { userId, localDate: { gte: streakFrom } },
        select: { localDate: true, track: true },
      }),
      db.graceDay.findMany({
        where: { userId, localDate: { gte: streakFrom } },
        select: { localDate: true },
      }),
      db.wordOfTheDay.findMany({
        where: {
          userId,
          localDate: {
            gte: localDateToDb(addDays(date, -REPEAT_HALF_DAYS)),
            lt: localDateToDb(date),
          },
        },
        select: { verseId: true, localDate: true },
      }),
    ]);

    const challenges: string[] = [];
    for (const { circle } of memberships) {
      if (!circle.challengeId) continue;
      const start = circle.challengeStartOn
        ? localDateFromDb(circle.challengeStartOn)
        : null;
      const days = circle.challenge?.days ?? 0;
      if (start && date < start) continue;
      if (start && days > 0 && date > addDays(start, days - 1)) continue;
      challenges.push(circle.challengeId);
    }

    let readingBook: string | null = null;
    if (position && position.updatedAt >= readingSince) {
      readingBook = position.book;
    } else if (reads[0] && reads[0].lastReadAt >= readingSince) {
      readingBook = reads[0].book;
    }

    const tickRows = ticks.map((t) => ({
      localDate: localDateFromDb(t.localDate),
      track: t.track,
    }));
    return {
      userId,
      date,
      today,
      now,
      optedIn: prefs?.personalWordOptIn ?? true,
      activeDayCount: activeCount[0]?.n ?? 0,
      profile: {
        tracks: prefs?.tracks ?? [],
        prayerPoints: points,
        sermonsWatched: sermons.flatMap((s) =>
          s.watchedAt
            ? [{ topic: s.sermon.topic, watchedAt: s.watchedAt }]
            : [],
        ),
        chapterReads: reads,
        challenges,
        feedback: feedback.map((f) => ({
          kind: f.kind,
          createdAt: f.createdAt,
          themes: f.verse.themes,
        })),
      },
      readingBook,
      progress: {
        done: doneByDay(tickRows),
        plan: prefs?.tracks?.length ? prefs.tracks : DEFAULT_PLAN,
        graceUsed: graces.map((g) => localDateFromDb(g.localDate)),
      },
      activeDays: new Set(tickRows.map((t) => t.localDate)),
      recentWords: words.map((w) => ({
        verseId: w.verseId,
        localDate: localDateFromDb(w.localDate),
      })),
    };
  }
}

// saved word → the app's shape
export function toView(word: SavedWord): WordOfTheDayView {
  const v = word.verse;
  return {
    date: word.date,
    verseId: v.id,
    ref: verseRefName({
      book: v.book,
      chapter: v.chapter,
      verse: v.verse,
      verseEnd: v.verseEnd,
    }),
    book: v.book,
    chapter: v.chapter,
    verse: v.verse,
    verseEnd: v.verseEnd,
    text: v.text,
    translation: 'KJV',
    thought: v.thought,
    reason: word.reason,
    source: word.source === 'PERSONAL' ? 'personal' : 'shared',
  };
}
