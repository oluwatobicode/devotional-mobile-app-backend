// shared k6 helpers: users, auth headers, seeded history and batches
import { SharedArray } from 'k6/data';

export const BASE = __ENV.BASE_URL || 'http://localhost:3100/v1';

// tokens.json from tokens.mjs: [{ id, email, tokens: [jwt, ...] }]
export const USERS = new SharedArray('users', () =>
  JSON.parse(open('../.out/tokens.json')),
);

// slice of users this run may touch, from FROM / TO env
export function userRange() {
  const from = Number(__ENV.FROM || 0);
  const to = Math.min(Number(__ENV.TO || USERS.length), USERS.length);
  return { from, to, size: to - from };
}

export function auth(token, extra = {}) {
  return {
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extra,
    },
  };
}

// small seeded random so each user's history is stable
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const BOOKS = [
  ['GEN', 50],
  ['EXO', 40],
  ['PSA', 150],
  ['PRO', 31],
  ['ISA', 66],
  ['MAT', 28],
  ['MRK', 16],
  ['LUK', 24],
  ['JHN', 21],
  ['ACT', 28],
  ['ROM', 16],
  ['1CO', 16],
  ['EPH', 6],
  ['PHP', 4],
  ['HEB', 13],
  ['JAS', 5],
];
const COLORS = ['tint-prayer', 'tint-green', 'tint-bible', 'tint-sermon'];
const PLANS = [
  'gospels-30',
  'proverbs-31',
  'new-believer-21',
  'psalms-comfort-14',
];
const WORDS =
  'Lord give me wisdom for my new job and peace in my family strength healing for my mother patience with my children provision this month guide my steps grace to forgive thank you for answered prayer'.split(
    ' ',
  );

export const dayStr = (msAgo) =>
  new Date(Date.now() - msAgo).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();

export function sentence(r, words) {
  const out = [];
  for (let i = 0; i < words; i++)
    out.push(WORDS[Math.floor(r() * WORDS.length)]);
  return out.join(' ');
}

// pads text to about n characters
export function textOf(r, n) {
  let t = '';
  while (t.length < n) t += sentence(r, 12) + '. ';
  return t.slice(0, n);
}

// ~550 changes: about six months of a fairly active user, points before sessions
export function history(userIndex, days = 180) {
  const r = rng(userIndex + 7);
  const now = Date.now();
  const DAY = 86400_000;
  const changes = [];
  const pointIds = [];
  for (let p = 0; p < 25; p++) {
    const id = `p${userIndex}-${p}`;
    pointIds.push(id);
    const created = now - (1 + Math.floor(r() * days)) * DAY;
    const answered = r() < 0.3;
    changes.push({
      type: 'prayerPoint',
      op: 'upsert',
      data: {
        id,
        text: textOf(r, 60 + Math.floor(r() * 140)),
        verses: [
          { ref: 'James 1:5', suggested: true },
          { ref: 'Phil 4:6-7', suggested: false },
        ].slice(0, 1 + Math.floor(r() * 2)),
        createdAt: iso(created),
        updatedAt: iso(created + 3600_000),
        answeredAt: answered ? iso(created + 2 * DAY) : null,
        testimony: answered ? textOf(r, 150) : null,
      },
    });
  }
  for (let d = days; d >= 1; d--) {
    if (r() > 0.8) continue;
    const date = dayStr(d * DAY);
    const at = now - d * DAY;
    changes.push({
      type: 'dayTrack',
      op: 'upsert',
      data: { localDate: date, track: 'bible', doneAt: iso(at) },
    });
    if (r() < 0.55) {
      changes.push({
        type: 'prayerSession',
        op: 'upsert',
        data: {
          id: `s${userIndex}-${d}`,
          date,
          minutes: 10 + Math.floor(r() * 20),
          points: 2,
          note: textOf(r, 40 + Math.floor(r() * 80)),
          pointIds: [pointIds[d % 25], pointIds[(d + 3) % 25]],
          startedAt: iso(at - 900_000),
          finishedAt: iso(at),
        },
      });
    }
    if (r() < 0.25)
      changes.push({
        type: 'dayTrack',
        op: 'upsert',
        data: { localDate: date, track: 'sermons', doneAt: iso(at) },
      });
  }
  for (let c = 0; c < 150; c++) {
    const [book, max] = BOOKS[c % BOOKS.length];
    const t = now - Math.floor(r() * days) * DAY;
    changes.push({
      type: 'chapterRead',
      op: 'upsert',
      data: {
        book,
        chapter: 1 + Math.floor(r() * max),
        firstReadAt: iso(t),
        lastReadAt: iso(t),
      },
    });
  }
  for (let h = 0; h < 70; h++) {
    const [book, max] = BOOKS[h % BOOKS.length];
    const t = now - Math.floor(r() * days) * DAY;
    changes.push({
      type: h < 55 ? 'highlight' : 'bookmark',
      op: 'upsert',
      data: {
        book,
        chapter: 1 + Math.floor(r() * max),
        verse: 1 + Math.floor(r() * 20),
        at: iso(t),
        ...(h < 55 ? { color: COLORS[h % 4] } : {}),
      },
    });
  }
  for (let s = 0; s < 15; s++) {
    const t = now - Math.floor(r() * days) * DAY;
    changes.push({
      type: 'sermonProgress',
      op: 'upsert',
      data: {
        sermonId: `loadSermon${String(s * 3).padStart(3, '0')}`,
        positionSec: 300 + s * 60,
        updatedAt: iso(t),
        ...(s % 2 ? { watchedAt: iso(t) } : {}),
      },
    });
    if (s < 5)
      changes.push({
        type: 'sermonNote',
        op: 'upsert',
        data: {
          sermonId: `loadSermon${String(s * 3).padStart(3, '0')}`,
          stoodOut: textOf(r, 120),
          verses: ['Hebrews 11:1'],
          action: textOf(r, 60),
          updatedAt: iso(t),
        },
      });
  }
  for (let p = 0; p < 2; p++) {
    const started = now - (20 + p * 30) * DAY;
    changes.push({
      type: 'planProgress',
      op: 'upsert',
      data: {
        planId: PLANS[(userIndex + p) % PLANS.length],
        startedAt: iso(started),
        done: Array.from({ length: 10 + p * 5 }, (_, k) => k + 1),
        active: p === 0,
        updatedAt: iso(now - DAY),
      },
    });
  }
  changes.push({
    type: 'biblePosition',
    op: 'upsert',
    data: { book: 'JHN', chapter: 3, updatedAt: iso(now - DAY) },
  });
  return changes;
}

// what a phone sends after a normal morning: 5-20 changes, today's ticks first
export function morningBatch(userIndex, iter) {
  const r = rng(userIndex * 1000 + iter + 1);
  const now = Date.now();
  const today = dayStr(0);
  const changes = [
    {
      type: 'dayTrack',
      op: 'upsert',
      data: { localDate: today, track: 'bible', doneAt: iso(now - 60_000) },
    },
  ];
  const id = `m${userIndex}-${iter}-${Math.floor(r() * 1e9)}`;
  changes.push({
    type: 'prayerPoint',
    op: 'upsert',
    data: {
      id,
      text: textOf(r, 120),
      verses: [{ ref: 'Psalm 23:1', suggested: true }],
      updatedAt: iso(now - 50_000),
    },
  });
  changes.push({
    type: 'prayerSession',
    op: 'upsert',
    data: {
      id: `ms-${id}`,
      date: today,
      minutes: 15,
      points: 1,
      note: textOf(r, 80),
      pointIds: [id],
      startedAt: iso(now - 950_000),
      finishedAt: iso(now - 40_000),
    },
  });
  const extra = 2 + Math.floor(r() * 15);
  for (let k = 0; k < extra; k++) {
    const [book, max] = BOOKS[Math.floor(r() * BOOKS.length)];
    const chapter = 1 + Math.floor(r() * max);
    if (k % 3 === 0)
      changes.push({
        type: 'highlight',
        op: 'upsert',
        data: {
          book,
          chapter,
          verse: 1 + Math.floor(r() * 20),
          color: COLORS[k % 4],
          at: iso(now - 30_000 + k),
        },
      });
    else
      changes.push({
        type: 'chapterRead',
        op: 'upsert',
        data: { book, chapter, lastReadAt: iso(now - 30_000 + k) },
      });
  }
  changes.push({
    type: 'biblePosition',
    op: 'upsert',
    data: {
      book: 'JHN',
      chapter: 1 + (iter % 21),
      updatedAt: iso(now - 20_000),
    },
  });
  return changes;
}

// 500 prayer points with long text and testimony: close to the 2 MB body limit
export function maxBatch(userIndex, iter) {
  const r = rng(userIndex * 7919 + iter);
  const now = Date.now();
  const text = textOf(r, 1990);
  const testimony = textOf(r, 1500);
  return Array.from({ length: 500 }, (_, k) => ({
    type: 'prayerPoint',
    op: 'upsert',
    data: {
      id: `x${iter}-${k}`,
      text,
      testimony,
      answeredAt: iso(now - 3600_000),
      verses: [{ ref: 'James 1:5', suggested: true }],
      updatedAt: iso(now - 60_000 + k),
    },
  }));
}
