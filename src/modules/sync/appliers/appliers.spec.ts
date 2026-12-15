import { randomBytes } from 'node:crypto';
import { UserKey } from '../../../common/crypto/user-key';
import type { Prisma } from '../../../generated/prisma/client';
import type { ApplyContext, ApplyOutcome } from './applier';
import { APPLIERS, APPLIER_BY_TYPE, syncChangeSchema } from '.';

/**
 * Merge rules per applier, against an in-memory stand-in for the Prisma transaction.
 * The real database runs the same appliers in test/sync.e2e-spec.ts.
 */

type Row = Record<string, unknown>;

/** Flattens Prisma's compound unique keys (`{ userId_days: { userId, days } }`). */
function flatWhere(where: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(where)) {
    if (
      v &&
      typeof v === 'object' &&
      !(v instanceof Date) &&
      !Array.isArray(v)
    ) {
      Object.assign(out, v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
const same = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : a === b;
const matches = (row: Row, where: Row) =>
  Object.entries(flatWhere(where)).every(([k, v]) => same(row[k], v));

class FakeTable {
  rows: Row[] = [];
  writes = 0;
  findUnique = ({ where }: { where: Row }) =>
    Promise.resolve(this.rows.find((r) => matches(r, where)) ?? null);
  findFirst = this.findUnique;
  findMany = ({ where }: { where: Row }) =>
    Promise.resolve(
      this.rows.filter((r) =>
        Object.entries(where).every(([k, v]) =>
          k === 'rev' ? true : same(r[k], v),
        ),
      ),
    );
  create = ({ data }: { data: Row }) => {
    const { user, ...rest } = data as Row & {
      user?: { connect: { id: string } };
    };
    const row = { ...rest, ...(user ? { userId: user.connect.id } : {}) };
    this.rows.push(row);
    this.writes++;
    return Promise.resolve(row);
  };
  update = ({ where, data }: { where: Row; data: Row }) => {
    const row = this.rows.find((r) => matches(r, where));
    if (!row) throw new Error('update: no row');
    Object.assign(row, data);
    this.writes++;
    return Promise.resolve(row);
  };
}

const TABLES = [
  'dayTrack',
  'graceDay',
  'milestoneSeen',
  'chapterRead',
  'biblePosition',
  'highlight',
  'bookmark',
  'sermonProgress',
  'sermon',
  'planProgress',
  'readingPlan',
  'inboxItem',
  'preferences',
] as const;
type Db = Record<(typeof TABLES)[number], FakeTable>;

const USER = 'u1';
const NOW = new Date('2026-12-13T10:00:00.000Z');
const T = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000).toISOString();

function setup(today = '2026-12-13', importing = false) {
  const db = Object.fromEntries(TABLES.map((t) => [t, new FakeTable()])) as Db;
  // notify() takes the recipient's sync lock (a no-op here).
  const tx = Object.assign({}, db, { $executeRaw: () => Promise.resolve(0) });
  const ctx: ApplyContext = {
    tx: tx as unknown as Prisma.TransactionClient,
    userId: USER,
    now: NOW,
    today,
    userKey: () => Promise.resolve(new UserKey(randomBytes(32))),
    importing,
  };
  const push = async (raw: object): Promise<ApplyOutcome> => {
    const applier = APPLIER_BY_TYPE.get((raw as { type: string }).type)!;
    const prepared = applier.prepare(raw);
    if ('invalid' in prepared) {
      return { ok: false, reason: 'VALIDATION_FAILED' };
    }
    return prepared.apply(ctx);
  };
  const writes = () => TABLES.reduce((n, t) => n + db[t].writes, 0);
  return { db, ctx, push, writes };
}

const OK = { ok: true };
const refused = (reason: string) => ({ ok: false, reason });

describe('the applier list', () => {
  it('has one applier per type and per table', () => {
    expect(new Set(APPLIERS.map((a) => a.type)).size).toBe(APPLIERS.length);
    expect(new Set(APPLIERS.map((a) => a.table)).size).toBe(APPLIERS.length);
  });

  it('covers the 14 synced tables', () => {
    expect(APPLIERS.map((a) => a.table).sort()).toEqual(
      [
        'Preferences',
        'DayTrack',
        'GraceDay',
        'MilestoneSeen',
        'ChapterRead',
        'BiblePosition',
        'Highlight',
        'Bookmark',
        'PrayerPoint',
        'PrayerSession',
        'SermonProgress',
        'SermonNote',
        'PlanProgress',
        'InboxItem',
      ].sort(),
    );
  });

  it('the union schema reads every type, and refuses an unknown one', () => {
    expect(
      syncChangeSchema.safeParse({
        type: 'highlight',
        op: 'delete',
        data: { book: 'JHN', chapter: 3, verse: 16, at: T(0) },
      }).success,
    ).toBe(true);
    expect(
      syncChangeSchema.safeParse({
        type: 'prayerPoint',
        op: 'upsert',
        data: {},
      }).success,
    ).toBe(false);
  });
});

describe('every applier: times more than 5 minutes ahead are refused (CLOCK_AHEAD)', () => {
  it('refuses the change and writes nothing; a slightly fast clock is fine', async () => {
    const { db, push } = setup();
    expect(
      await push({
        type: 'biblePosition',
        op: 'upsert',
        data: { book: 'GEN', chapter: 3, updatedAt: T(60) },
      }),
    ).toEqual(refused('CLOCK_AHEAD'));
    expect(db.biblePosition.rows).toHaveLength(0);
    // Any time in the change counts, not only updatedAt.
    expect(
      await push({
        type: 'chapterRead',
        op: 'upsert',
        data: { book: 'GEN', chapter: 1, lastReadAt: T(60) },
      }),
    ).toEqual(refused('CLOCK_AHEAD'));
    // 4 minutes ahead is a slightly fast clock: kept as sent.
    await push({
      type: 'biblePosition',
      op: 'upsert',
      data: { book: 'GEN', chapter: 4, updatedAt: T(4) },
    });
    expect(db.biblePosition.rows[0]).toMatchObject({
      chapter: 4,
      updatedAt: new Date(T(4)),
    });
  });
});

describe('dayTrack: add-only, inside the date window', () => {
  const change = (localDate: string, extra: object = {}) => ({
    type: 'dayTrack',
    op: 'upsert',
    data: { localDate, track: 'bible', ...extra },
  });

  it('adds a day once; the same day and track again changes nothing', async () => {
    const { db, push, writes } = setup();
    expect(await push(change('2026-12-13', { id: 'a1' }))).toEqual(OK);
    expect(await push(change('2026-12-13', { id: 'a2' }))).toEqual(OK);
    expect(db.dayTrack.rows).toHaveLength(1);
    expect(db.dayTrack.rows[0]).toMatchObject({
      id: 'a1',
      track: 'BIBLE',
      doneAt: NOW,
    });
    expect(writes()).toBe(1);
  });

  it('accepts today - 3 to today + 1 and refuses outside', async () => {
    const { push } = setup();
    expect(await push(change('2026-12-10'))).toEqual(OK);
    expect(await push(change('2026-12-14'))).toEqual(OK);
    expect(await push(change('2026-12-09'))).toEqual(refused('DATE_TOO_OLD'));
    expect(await push(change('2026-12-15'))).toEqual(refused('DATE_IN_FUTURE'));
  });

  it('a day already there is applied even when it is now too old (a retried push)', async () => {
    const { db, push } = setup();
    await push(change('2026-12-10'));
    const later = setup('2026-12-20');
    later.db.dayTrack.rows = db.dayTrack.rows;
    expect(await later.push(change('2026-12-10'))).toEqual(OK);
  });

  it('prayer is ticked by a finished session: a pushed prayer tick only confirms one', async () => {
    const { db, push, writes } = setup();
    const prayer = (localDate: string) => ({
      ...change(localDate),
      data: { localDate, track: 'prayer' },
    });
    expect(await push(prayer('2026-12-13'))).toEqual(
      refused('PRAYER_NEEDS_SESSION'),
    );
    // The window is checked first, so an old day says so.
    expect(await push(prayer('2026-12-01'))).toEqual(refused('DATE_TOO_OLD'));
    expect(writes()).toBe(0);
    // The session's tick is there: the pushed one is applied with nothing to do.
    db.dayTrack.rows.push({
      id: 's1',
      userId: USER,
      localDate: new Date('2026-12-13T00:00:00Z'),
      track: 'PRAYER',
    });
    expect(await push(prayer('2026-12-13'))).toEqual(OK);
    expect(writes()).toBe(0);
  });

  it('refuses an id that belongs to another row', async () => {
    const { db, push } = setup();
    db.dayTrack.rows.push({ id: 'taken', userId: 'u2' });
    expect(await push(change('2026-12-13', { id: 'taken' }))).toEqual(
      refused('ID_TAKEN'),
    );
  });

  it('refuses a bad shape', async () => {
    const { push } = setup();
    expect(await push(change('2026-02-30'))).toEqual(
      refused('VALIDATION_FAILED'),
    );
    expect(
      await push({
        type: 'dayTrack',
        op: 'upsert',
        data: { localDate: '2026-12-13', track: 'fasting' },
      }),
    ).toEqual(refused('VALIDATION_FAILED'));
  });
});

describe('dayTrack and graceDay during the first sign-in upload (importing)', () => {
  const day = (localDate: string, track = 'bible') => ({
    type: 'dayTrack',
    op: 'upsert',
    data: { localDate, track },
  });
  const grace = (localDate: string) => ({
    type: 'graceDay',
    op: 'upsert',
    data: { localDate },
  });

  it('takes any day from 2020 to today + 1', async () => {
    const { db, push } = setup('2026-12-13', true);
    expect(await push(day('2025-06-01'))).toEqual(OK);
    expect(await push(day('2020-01-01'))).toEqual(OK);
    expect(await push(day('2026-12-14'))).toEqual(OK);
    expect(await push(day('2019-12-31'))).toEqual(refused('DATE_TOO_OLD'));
    expect(await push(day('2026-12-15'))).toEqual(refused('DATE_IN_FUTURE'));
    expect(db.dayTrack.rows).toHaveLength(3);
  });

  it('takes a Prayer tick without a session', async () => {
    const { db, push } = setup('2026-12-13', true);
    expect(await push(day('2025-06-01', 'prayer'))).toEqual(OK);
    expect(db.dayTrack.rows[0]).toMatchObject({ track: 'PRAYER' });
  });

  it('old grace days still count against their month', async () => {
    const { push } = setup('2026-12-13', true);
    expect(await push(grace('2025-03-04'))).toEqual(OK);
    expect(await push(grace('2025-03-10'))).toEqual(OK);
    expect(await push(grace('2025-03-20'))).toEqual(refused('GRACE_DAY_LIMIT'));
    expect(await push(grace('2019-05-01'))).toEqual(refused('DATE_TOO_OLD'));
  });
});

describe('graceDay: add-only, monthly limit as the app counts it', () => {
  const change = (localDate: string) => ({
    type: 'graceDay',
    op: 'upsert',
    data: { localDate },
  });

  it('allows two a month, then refuses; the same day again is fine', async () => {
    const { db, push } = setup();
    db.graceDay.rows.push({
      id: 'old',
      userId: USER,
      localDate: new Date('2026-12-02T00:00:00Z'),
    });
    expect(await push(change('2026-12-11'))).toEqual(OK);
    expect(await push(change('2026-12-12'))).toEqual(
      refused('GRACE_DAY_LIMIT'),
    );
    expect(await push(change('2026-12-11'))).toEqual(OK);
    expect(db.graceDay.rows).toHaveLength(2);
  });

  it('on 1 January, 31 December counts against January', async () => {
    const { db, push } = setup('2027-01-01');
    for (const d of ['2026-12-05', '2026-12-20']) {
      db.graceDay.rows.push({
        id: d,
        userId: USER,
        localDate: new Date(`${d}T00:00:00Z`),
      });
    }
    expect(await push(change('2026-12-31'))).toEqual(OK);
  });

  it('only counts this user', async () => {
    const { db, push } = setup();
    for (const d of ['2026-12-01', '2026-12-02']) {
      db.graceDay.rows.push({
        id: d,
        userId: 'u2',
        localDate: new Date(`${d}T00:00:00Z`),
      });
    }
    expect(await push(change('2026-12-12'))).toEqual(OK);
  });

  it('checks the date window', async () => {
    const { push } = setup();
    expect(await push(change('2026-12-01'))).toEqual(refused('DATE_TOO_OLD'));
  });
});

describe('milestone: add-only', () => {
  it('records 7, 30 and 100 once each; nothing else', async () => {
    const { db, push, writes } = setup();
    const m = (days: number) => ({
      type: 'milestone',
      op: 'upsert',
      data: { days },
    });
    expect(await push(m(7))).toEqual(OK);
    expect(await push(m(7))).toEqual(OK);
    expect(await push(m(30))).toEqual(OK);
    expect(await push(m(8))).toEqual(refused('VALIDATION_FAILED'));
    expect(db.milestoneSeen.rows.map((r) => r.days)).toEqual([7, 30]);
    // Each first time also makes the badge's inbox item (the app's text), once.
    expect(db.inboxItem.rows).toEqual([
      expect.objectContaining({
        id: `srv-milestone-7-${USER}`,
        userId: USER,
        title: 'New badge: 7-day streak',
        body: 'A whole week with God. Lamb is throwing a party.',
        icon: 'badge',
        href: '/settings/badges',
        createdAt: NOW,
      }),
      expect.objectContaining({
        id: `srv-milestone-30-${USER}`,
        title: 'New badge: 30-day streak',
      }),
    ]);
    expect(writes()).toBe(4);
  });
});

describe('chapterRead: add-only, first read earliest and last read latest', () => {
  const read = (extra: object) => ({
    type: 'chapterRead',
    op: 'upsert',
    data: { book: 'JHN', chapter: 3, ...extra },
  });

  it('keeps the earliest first and the latest last; the same again writes nothing', async () => {
    const { db, push, writes } = setup();
    await push(read({ firstReadAt: T(-60), lastReadAt: T(-60) }));
    await push(read({ lastReadAt: T(-10) }));
    await push(read({ firstReadAt: T(-120) }));
    expect(db.chapterRead.rows[0]).toMatchObject({
      firstReadAt: new Date(T(-120)),
      lastReadAt: new Date(T(-10)),
    });
    const before = writes();
    await push(read({ firstReadAt: T(-60), lastReadAt: T(-30) }));
    expect(writes()).toBe(before);
  });

  it('without times, pushing the same chapter again later writes nothing (a retried push)', async () => {
    const { db, ctx, push, writes } = setup();
    await push(read({}));
    expect(db.chapterRead.rows[0]).toMatchObject({
      firstReadAt: NOW,
      lastReadAt: NOW,
    });
    const before = writes();
    ctx.now = new Date(NOW.getTime() + 3600_000);
    expect(await push(read({}))).toEqual(OK);
    expect(writes()).toBe(before);
    expect(db.chapterRead.rows[0]).toMatchObject({ lastReadAt: NOW });
  });

  it('refuses a chapter the book doesn’t have, or an unknown book', async () => {
    const { push } = setup();
    expect(await push(read({ chapter: 22 }))).toEqual(
      refused('VALIDATION_FAILED'),
    );
    expect(
      await push({
        type: 'chapterRead',
        op: 'upsert',
        data: { book: 'genesis', chapter: 1 },
      }),
    ).toEqual(refused('VALIDATION_FAILED'));
  });
});

describe('biblePosition: one row, latest updatedAt wins', () => {
  it('a newer position replaces, an older or equal one is ignored', async () => {
    const { db, push, writes } = setup();
    const pos = (chapter: number, updatedAt: string) => ({
      type: 'biblePosition',
      op: 'upsert',
      data: { book: 'ROM', chapter, updatedAt },
    });
    await push(pos(8, T(-10)));
    await push(pos(9, T(-5)));
    await push(pos(1, T(-20)));
    const n = writes();
    await push(pos(2, T(-5)));
    expect(writes()).toBe(n);
    expect(db.biblePosition.rows).toHaveLength(1);
    expect(db.biblePosition.rows[0]).toMatchObject({ chapter: 9 });
  });
});

describe('highlight: per verse, latest at wins, tombstones', () => {
  const up = (color: string, at: string) => ({
    type: 'highlight',
    op: 'upsert',
    data: { book: 'JHN', chapter: 3, verse: 16, color, at },
  });
  const del = (at: string) => ({
    type: 'highlight',
    op: 'delete',
    data: { book: 'JHN', chapter: 3, verse: 16, at },
  });

  it('a newer colour replaces an older one', async () => {
    const { db, push } = setup();
    await push(up('tint-green', T(-10)));
    await push(up('tint-bible', T(-5)));
    await push(up('tint-sermon', T(-7)));
    expect(db.highlight.rows).toHaveLength(1);
    expect(db.highlight.rows[0]).toMatchObject({
      color: 'TINT_BIBLE',
      deletedAt: null,
    });
  });

  it('a delete is not undone by an older colour; a newer one brings it back', async () => {
    const { db, push } = setup();
    await push(up('tint-green', T(-10)));
    await push(del(T(-5)));
    await push(up('tint-bible', T(-7)));
    expect(db.highlight.rows[0]).toMatchObject({
      deletedAt: new Date(T(-5)),
    });
    await push(up('tint-bible', T(-1)));
    expect(db.highlight.rows[0]).toMatchObject({
      color: 'TINT_BIBLE',
      deletedAt: null,
    });
  });

  it('a delete the server never saw leaves a tombstone, so an older colour stays deleted', async () => {
    const { db, push } = setup();
    await push(del(T(-5)));
    await push(up('tint-green', T(-10)));
    expect(db.highlight.rows).toHaveLength(1);
    expect(db.highlight.rows[0].deletedAt).toEqual(new Date(T(-5)));
  });

  it('on a tie the delete wins; the same change twice writes once', async () => {
    const { db, push, writes } = setup();
    await push(up('tint-green', T(-5)));
    await push(del(T(-5)));
    expect(db.highlight.rows[0].deletedAt).toEqual(new Date(T(-5)));
    const n = writes();
    await push(del(T(-5)));
    await push(up('tint-green', T(-5)));
    expect(writes()).toBe(n);
  });

  it('needs a colour to colour a verse', async () => {
    const { push } = setup();
    expect(
      await push({
        type: 'highlight',
        op: 'upsert',
        data: { book: 'JHN', chapter: 3, verse: 16, at: T(0) },
      }),
    ).toEqual(refused('VALIDATION_FAILED'));
  });
});

describe('bookmark: per verse, latest at wins, tombstones', () => {
  const mark = (op: string, at: string) => ({
    type: 'bookmark',
    op,
    data: { book: 'PSA', chapter: 23, verse: 1, at },
  });

  it('remove beats an older add; a newer add brings it back', async () => {
    const { db, push } = setup();
    await push(mark('upsert', T(-10)));
    await push(mark('delete', T(-5)));
    await push(mark('upsert', T(-8)));
    expect(db.bookmark.rows[0].deletedAt).toEqual(new Date(T(-5)));
    await push(mark('upsert', T(-2)));
    expect(db.bookmark.rows[0]).toMatchObject({
      createdAt: new Date(T(-2)),
      deletedAt: null,
    });
  });

  it('an older remove doesn’t delete a newer bookmark', async () => {
    const { db, push } = setup();
    await push(mark('upsert', T(-5)));
    await push(mark('delete', T(-10)));
    expect(db.bookmark.rows[0].deletedAt).toBeNull();
  });
});

describe('sermonProgress: latest updatedAt wins the position, watched is add-only', () => {
  const progress = (data: object) => ({
    type: 'sermonProgress',
    op: 'upsert',
    data: { sermonId: 'yt123', ...data },
  });

  it('needs the sermon to exist', async () => {
    const { push } = setup();
    expect(await push(progress({ positionSec: 10, updatedAt: T(-1) }))).toEqual(
      refused('UNKNOWN_SERMON'),
    );
  });

  it('keeps the newest position and the earliest watchedAt, never unwatching', async () => {
    const { db, push } = setup();
    db.sermon.rows.push({ id: 'yt123' });
    await push(progress({ positionSec: 100, updatedAt: T(-30) }));
    await push(
      progress({ positionSec: 900, watchedAt: T(-20), updatedAt: T(-20) }),
    );
    // An older phone: earlier position, not watched. Position stays, watched stays.
    await push(
      progress({ positionSec: 50, watchedAt: null, updatedAt: T(-25) }),
    );
    expect(db.sermonProgress.rows[0]).toMatchObject({
      positionSec: 900,
      watchedAt: new Date(T(-20)),
    });
    // An older phone that watched earlier: watchedAt moves earlier, position stays.
    await push(progress({ watchedAt: T(-40), updatedAt: T(-40) }));
    expect(db.sermonProgress.rows[0]).toMatchObject({
      positionSec: 900,
      watchedAt: new Date(T(-40)),
      updatedAt: new Date(T(-20)),
    });
    // A newer position, watched left out: watched stays.
    await push(progress({ positionSec: 0, updatedAt: T(-1) }));
    expect(db.sermonProgress.rows[0]).toMatchObject({
      positionSec: 0,
      watchedAt: new Date(T(-40)),
    });
  });
});

describe('planProgress: per plan, latest updatedAt wins (the whole row)', () => {
  const plan = (data: object) => ({
    type: 'planProgress',
    op: 'upsert',
    data: { planId: 'gospels-30', startedAt: T(-1000), ...data },
  });

  it('needs the plan to exist', async () => {
    const { push } = setup();
    expect(await push(plan({ done: [], updatedAt: T(-1) }))).toEqual(
      refused('UNKNOWN_PLAN'),
    );
  });

  it('a newer row replaces the older one (a restart clears done); an older one is ignored', async () => {
    const { db, push } = setup();
    db.readingPlan.rows.push({ id: 'gospels-30' });
    await push(plan({ done: [3, 1, 2, 2], active: true, updatedAt: T(-30) }));
    expect(db.planProgress.rows[0]).toMatchObject({
      daysDone: [1, 2, 3],
      active: true,
    });
    await push(plan({ startedAt: T(-5), done: [], updatedAt: T(-5) }));
    await push(plan({ done: [1, 2, 3, 4], updatedAt: T(-10) }));
    expect(db.planProgress.rows[0]).toMatchObject({
      daysDone: [],
      active: false,
      startedAt: new Date(T(-5)),
    });
  });
});

describe('planProgress delete (leaving a plan, block 4.0a): tombstone rules like highlights', () => {
  const start = (data: object) => ({
    type: 'planProgress',
    op: 'upsert',
    data: { planId: 'gospels-30', startedAt: T(-1000), ...data },
  });
  const leave = (updatedAt: string, planId = 'gospels-30') => ({
    type: 'planProgress',
    op: 'delete',
    data: { planId, updatedAt },
  });
  const withPlan = () => {
    const s = setup();
    s.db.readingPlan.rows.push({ id: 'gospels-30' });
    return s;
  };

  it('a newer delete leaves a tombstone with the progress wiped; an older tick can’t bring it back', async () => {
    const { db, push } = withPlan();
    await push(start({ done: [1, 2], active: true, updatedAt: T(-30) }));
    expect(await push(leave(T(-10)))).toEqual(OK);
    expect(db.planProgress.rows[0]).toMatchObject({
      daysDone: [],
      active: false,
      deletedAt: new Date(T(-10)),
      tombstonedAt: NOW,
      updatedAt: new Date(T(-10)),
    });
    await push(start({ done: [1, 2, 3], updatedAt: T(-20) }));
    expect(db.planProgress.rows[0]).toMatchObject({
      deletedAt: new Date(T(-10)),
      daysDone: [],
    });
  });

  it('a newer start brings it back and clears the tombstone', async () => {
    const { db, push } = withPlan();
    await push(leave(T(-10)));
    await push(
      start({ startedAt: T(-2), done: [], active: true, updatedAt: T(-2) }),
    );
    expect(db.planProgress.rows[0]).toMatchObject({
      startedAt: new Date(T(-2)),
      deletedAt: null,
      tombstonedAt: null,
      active: true,
    });
  });

  it('on a tie the delete wins; a repeated delete writes nothing', async () => {
    const { db, push, writes } = withPlan();
    await push(start({ done: [1], updatedAt: T(-10) }));
    await push(leave(T(-10)));
    expect(db.planProgress.rows[0].deletedAt).toEqual(new Date(T(-10)));
    const before = writes();
    expect(await push(leave(T(-10)))).toEqual(OK);
    expect(await push(start({ done: [1], updatedAt: T(-10) }))).toEqual(OK);
    expect(writes()).toBe(before);
  });

  it('a delete for a plan the user never synced leaves a tombstone; an unknown plan is refused', async () => {
    const { db, push } = withPlan();
    expect(await push(leave(T(-5)))).toEqual(OK);
    expect(db.planProgress.rows[0]).toMatchObject({
      userId: USER,
      planId: 'gospels-30',
      startedAt: new Date(T(-5)),
      deletedAt: new Date(T(-5)),
    });
    expect(await push(leave(T(-5), 'no-such-plan'))).toEqual(
      refused('UNKNOWN_PLAN'),
    );
  });
});

describe('inboxItem: read and dismissed only, add-only', () => {
  it('refuses an item the user doesn’t have; keeps the earliest read time', async () => {
    const { db, push, writes } = setup();
    db.inboxItem.rows.push(
      { id: 'srv-1', userId: USER, readAt: null, dismissedAt: null },
      { id: 'srv-2', userId: 'u2', readAt: null, dismissedAt: null },
    );
    const mark = (id: string, data: object) => ({
      type: 'inboxItem',
      op: 'upsert',
      data: { id, ...data },
    });
    expect(await push(mark('srv-2', { readAt: T(-1) }))).toEqual(
      refused('UNKNOWN_INBOX_ITEM'),
    );
    expect(await push(mark('srv-1', {}))).toEqual(refused('VALIDATION_FAILED'));
    await push(mark('srv-1', { readAt: T(-5) }));
    await push(mark('srv-1', { readAt: T(-10) }));
    await push(mark('srv-1', { readAt: T(-1), dismissedAt: T(-1) }));
    expect(db.inboxItem.rows[0]).toMatchObject({
      readAt: new Date(T(-10)),
      dismissedAt: new Date(T(-1)),
    });
    const n = writes();
    await push(mark('srv-1', { readAt: T(-1), dismissedAt: T(-1) }));
    expect(writes()).toBe(n);
    expect(db.inboxItem.rows[1].readAt).toBeNull();
  });
});

describe('preferences: one row, latest updatedAt wins, only sent fields change', () => {
  const prefs = (data: object) => ({
    type: 'preferences',
    op: 'upsert',
    data,
  });

  it('creates the row with defaults when missing', async () => {
    const { db, push } = setup();
    await push(prefs({ tracks: ['prayer'], updatedAt: T(-5) }));
    expect(db.preferences.rows[0]).toMatchObject({
      userId: USER,
      tracks: ['PRAYER'],
      quietTime: 'MORNING',
      updatedAt: new Date(T(-5)),
    });
  });

  it('maps the app’s names to the columns; an older edit is ignored', async () => {
    const { db, push } = setup();
    db.preferences.rows.push({
      userId: USER,
      tracks: ['BIBLE', 'PRAYER'],
      theme: 'system',
      notifyCircles: false,
      wardrobe: [],
      updatedAt: new Date(0),
    });
    await push(
      prefs({
        tracks: ['bible', 'prayer', 'sermons'],
        quietTime: 'evening',
        theme: 'dark',
        wearing: ['crown'],
        notifications: { circleActivity: true },
        updatedAt: T(-5),
      }),
    );
    await push(prefs({ theme: 'light', updatedAt: T(-6) }));
    expect(db.preferences.rows[0]).toMatchObject({
      tracks: ['BIBLE', 'PRAYER', 'SERMONS'],
      quietTime: 'EVENING',
      theme: 'dark',
      wardrobe: ['crown'],
      notifyCircles: true,
    });
  });
});
