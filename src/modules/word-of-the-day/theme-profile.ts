import type {
  SermonTopic,
  Track,
  VerseFeedbackKind,
} from '../../generated/prisma/client';
import { isTheme, type Theme, THEME_IDS } from '../../types/themes';
import {
  ANSWERED_THEMES,
  BOOK_THEMES,
  CHALLENGE_THEMES,
  SERMON_TOPIC_THEMES,
  TRACK_THEMES,
  WAITING_THEMES,
} from './theme-sources';

// user theme profile: signals → decayed scores → top theme = 1 (backend.md §12.4)

export const HALF_LIFE_DAYS = 7;
const DAY_MS = 86_400_000;

// signal weights (backend.md §12.3)
export const SIGNAL_WEIGHTS = {
  prayerSaved: 3.0,
  prayerAnswered: 2.0,
  prayerWaiting: 1.0,
  sermon: 1.5,
  reading: 1.0,
  challenge: 1.0,
  onboarding: 0.5,
  spokeToMe: 2.0,
  saved: 1.0,
  shared: 1.0,
  skipped: -0.5,
} as const;

// a prayer point counts as waiting this long after it was saved
export const WAITING_AFTER_DAYS = 30;

export type SignalSource =
  | 'prayerSaved'
  | 'prayerAnswered'
  | 'prayerWaiting'
  | 'sermon'
  | 'reading'
  | 'challenge'
  | 'onboarding'
  | 'feedback';

// one weighted push towards a theme; at null = no decay (ongoing state)
export interface Signal {
  theme: Theme;
  weight: number;
  at: Date | null;
  source: SignalSource;
  // book code (reading) or sermon topic (sermon), for the reason line
  detail?: string;
}

// what the profile is built from; no private text ever reaches here
export interface ProfileInput {
  tracks: readonly Track[];
  prayerPoints: readonly {
    themes: readonly string[];
    createdAt: Date;
    answeredAt: Date | null;
  }[];
  sermonsWatched: readonly { topic: SermonTopic | null; watchedAt: Date }[];
  chapterReads: readonly {
    book: string;
    firstReadAt: Date;
    lastReadAt: Date;
  }[];
  // active circle challenge ids
  challenges: readonly string[];
  feedback: readonly {
    kind: VerseFeedbackKind;
    createdAt: Date;
    themes: readonly string[];
  }[];
}

export interface ThemeProfile {
  // top theme = 1.0; themes at or below zero left out
  scores: Partial<Record<Theme, number>>;
  // decayed contribution per theme and source (or source:detail)
  parts: Partial<Record<Theme, Record<string, number>>>;
}

// 0.5 ^ (age / 7); future events count fully
export function decay(ageDays: number): number {
  return Math.pow(0.5, Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

const FEEDBACK_WEIGHT: Readonly<Record<VerseFeedbackKind, number>> = {
  SPOKE_TO_ME: SIGNAL_WEIGHTS.spokeToMe,
  SAVED: SIGNAL_WEIGHTS.saved,
  SHARED: SIGNAL_WEIGHTS.shared,
  SKIPPED: SIGNAL_WEIGHTS.skipped,
};

const themesOf = (list: readonly string[]): Theme[] => [
  ...new Set(list.filter(isTheme)),
];

// raw rows → signals as of `now`
export function collectSignals(input: ProfileInput, now: Date): Signal[] {
  const out: Signal[] = [];
  const add = (
    themes: readonly Theme[],
    weight: number,
    at: Date | null,
    source: SignalSource,
    detail?: string,
  ) => {
    for (const theme of themes) out.push({ theme, weight, at, source, detail });
  };

  for (const p of input.prayerPoints) {
    add(
      themesOf(p.themes),
      SIGNAL_WEIGHTS.prayerSaved,
      p.createdAt,
      'prayerSaved',
    );
    if (p.answeredAt) {
      add(
        ANSWERED_THEMES,
        SIGNAL_WEIGHTS.prayerAnswered,
        p.answeredAt,
        'prayerAnswered',
      );
    } else {
      const since = new Date(
        p.createdAt.getTime() + WAITING_AFTER_DAYS * DAY_MS,
      );
      if (since <= now) {
        add(
          WAITING_THEMES,
          SIGNAL_WEIGHTS.prayerWaiting,
          since,
          'prayerWaiting',
        );
      }
    }
  }

  for (const s of input.sermonsWatched) {
    if (!s.topic) continue;
    add(
      SERMON_TOPIC_THEMES[s.topic],
      SIGNAL_WEIGHTS.sermon,
      s.watchedAt,
      'sermon',
      s.topic,
    );
  }

  // one signal per book and day read (first and last read days are all we keep)
  const days = new Map<string, Date>();
  for (const r of input.chapterReads) {
    for (const at of [r.firstReadAt, r.lastReadAt]) {
      days.set(`${r.book}|${at.toISOString().slice(0, 10)}`, at);
    }
  }
  for (const [key, at] of days) {
    const book = key.split('|')[0];
    add(BOOK_THEMES[book] ?? [], SIGNAL_WEIGHTS.reading, at, 'reading', book);
  }

  for (const id of new Set(input.challenges)) {
    add(
      CHALLENGE_THEMES[id] ?? [],
      SIGNAL_WEIGHTS.challenge,
      null,
      'challenge',
    );
  }
  for (const track of new Set(input.tracks)) {
    add(
      TRACK_THEMES[track] ?? [],
      SIGNAL_WEIGHTS.onboarding,
      null,
      'onboarding',
    );
  }
  for (const f of input.feedback) {
    add(themesOf(f.themes), FEEDBACK_WEIGHT[f.kind], f.createdAt, 'feedback');
  }
  return out;
}

// signals → decayed, normalised profile
export function buildProfile(
  signals: readonly Signal[],
  now: Date,
): ThemeProfile {
  const raw = new Map<Theme, number>();
  const parts: Partial<Record<Theme, Record<string, number>>> = {};
  for (const s of signals) {
    const ageDays = s.at ? (now.getTime() - s.at.getTime()) / DAY_MS : 0;
    const value = s.weight * decay(ageDays);
    raw.set(s.theme, (raw.get(s.theme) ?? 0) + value);
    const p = (parts[s.theme] ??= {});
    const key = s.detail ? `${s.source}:${s.detail}` : s.source;
    p[key] = (p[key] ?? 0) + value;
  }
  const top = Math.max(0, ...raw.values());
  const scores: Partial<Record<Theme, number>> = {};
  if (top > 0) {
    for (const theme of THEME_IDS) {
      const v = raw.get(theme) ?? 0;
      if (v > 0) scores[theme] = v / top;
    }
  }
  return { scores, parts };
}

// the source that added the most to a theme, with its detail
export function topSource(
  profile: ThemeProfile,
  theme: Theme,
): { source: SignalSource; detail?: string } | null {
  let best: [string, number] | null = null;
  for (const entry of Object.entries(profile.parts[theme] ?? {})) {
    if (entry[1] > 0 && (!best || entry[1] > best[1])) best = entry;
  }
  if (!best) return null;
  const [source, detail] = best[0].split(':') as [SignalSource, string?];
  return detail ? { source, detail } : { source };
}
