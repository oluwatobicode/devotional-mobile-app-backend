import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DecryptionError } from '../../../common/crypto/aes-gcm';
import { UserKey } from '../../../common/crypto/user-key';
import type { Prisma } from '../../../generated/prisma/client';
import type { ApplyContext, ApplyOutcome, PulledRow } from './applier';
import { APPLIER_BY_TYPE } from '.';
import { TEXT_CONTEXT } from './private-text';

/**
 * The private types (block 3.4b): merge rules and the encryption mapping, against an
 * in-memory stand-in for the tables they touch. The real database runs the same appliers in
 * test/sync-private.e2e-spec.ts.
 */

type Row = Record<string, unknown>;
const USER = 'u1';
const NOW = new Date('2026-12-13T10:00:00.000Z');
const T = (minutes: number) =>
  new Date(NOW.getTime() + minutes * 60_000).toISOString();
const DAY = (d: string) => new Date(`${d}T00:00:00.000Z`);
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : v);

type Key = { userId: string; id: string };
const same = (k: Key) => (row: Row) =>
  row.userId === k.userId && row.id === k.id;

/** Just enough of Prisma for these appliers. Counts writes to the synced tables. */
function fakeDb() {
  const points: Row[] = [];
  const verses: Row[] = [];
  const sessions: Row[] = [];
  const links: Row[] = [];
  const days: Row[] = [];
  const notes: Row[] = [];
  const sermons = new Set(['s1']);
  let writes = 0;
  let rev = 0n;
  const bump = (row: Row) => {
    row.rev = ++rev;
    writes++;
  };
  const pointWithVerses = (p: Row) => ({
    ...p,
    verses: verses
      .filter((v) => v.pointId === p.id)
      .sort((a, b) => Number(a.position) - Number(b.position)),
  });
  const db = {
    prayerPoint: {
      findUnique: ({ where }: { where: { userId_id: Key } }) =>
        Promise.resolve(points.find(same(where.userId_id)) ?? null),
      findMany: ({ where }: { where: { userId: string; id?: { in: string[] } } }) =>
        Promise.resolve(
          points
            .filter((p) => p.userId === where.userId)
            .filter((p) => !where.id || where.id.in.includes(p.id as string))
            .map(pointWithVerses),
        ),
      create: ({ data }: { data: Row & { verses: { create: Row[] } } }) => {
        const { verses: v, ...row } = data;
        for (const verse of v.create) verses.push({ ...verse, pointId: row.id });
        points.push(row);
        bump(row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { userId_id: Key }; data: Row & { verses: { create: Row[] } } }) => {
        const row = points.find(same(where.userId_id))!;
        const { verses: v, ...rest } = data;
        for (let i = verses.length - 1; i >= 0; i--) {
          if (verses[i].pointId === where.userId_id.id) verses.splice(i, 1);
        }
        for (const verse of v.create) verses.push({ ...verse, pointId: row.id });
        Object.assign(row, rest);
        bump(row);
        return Promise.resolve(row);
      },
    },
    prayerSession: {
      findUnique: ({ where }: { where: { userId_id: Key } }) =>
        Promise.resolve(sessions.find(same(where.userId_id)) ?? null),
      findMany: ({ where }: { where: { userId: string } }) =>
        Promise.resolve(
          sessions
            .filter((s) => s.userId === where.userId)
            .map((s) => ({
              ...s,
              points: links.filter((l) => l.sessionId === s.id),
            })),
        ),
      create: ({ data }: { data: Row & { points: { create: Row[] } } }) => {
        const { points: p, ...row } = data;
        for (const l of p.create) links.push({ ...l, sessionId: row.id });
        sessions.push(row);
        bump(row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { userId_id: Key }; data: Row & { points: { create: Row[] } } }) => {
        const row = sessions.find(same(where.userId_id))!;
        const { points: p, ...rest } = data;
        for (let i = links.length - 1; i >= 0; i--) {
          if (links[i].sessionId === where.userId_id.id) links.splice(i, 1);
        }
        for (const l of p.create) links.push({ ...l, sessionId: row.id });
        Object.assign(row, rest);
        bump(row);
        return Promise.resolve(row);
      },
    },
    dayTrack: {
      findUnique: ({ where }: { where: { userId_localDate_track: Row } }) => {
        const k = where.userId_localDate_track;
        return Promise.resolve(
          days.find(
            (d) =>
              d.userId === k.userId &&
              ms(d.localDate) === ms(k.localDate) &&
              d.track === k.track,
          ) ?? null,
        );
      },
      create: ({ data }: { data: Row }) => {
        days.push(data);
        writes++;
        return Promise.resolve(data);
      },
    },
    sermon: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(sermons.has(where.id) ? { id: where.id } : null),
    },
    sermonNote: {
      findUnique: ({ where }: { where: { userId_sermonId: Row } }) => {
        const k = where.userId_sermonId;
        return Promise.resolve(
          notes.find((n) => n.userId === k.userId && n.sermonId === k.sermonId) ??
            null,
        );
      },
      findMany: ({ where }: { where: { userId: string } }) =>
        Promise.resolve(notes.filter((n) => n.userId === where.userId)),
      create: ({ data }: { data: Row }) => {
        notes.push(data);
        bump(data);
        return Promise.resolve(data);
      },
      update: ({ where, data }: { where: { userId_sermonId: Row }; data: Row }) => {
        const k = where.userId_sermonId;
        const row = notes.find(
          (n) => n.userId === k.userId && n.sermonId === k.sermonId,
        )!;
        Object.assign(row, data);
        bump(row);
        return Promise.resolve(row);
      },
    },
  };
  return {
    db,
    points,
    verses,
    sessions,
    links,
    days,
    notes,
    writes: () => writes,
  };
} // prettier-ignore

function setup(today = '2026-12-13') {
  const fake = fakeDb();
  const key = new UserKey(randomBytes(32));
  let keyLoads = 0;
  const userKey = () => {
    keyLoads++;
    return Promise.resolve(key);
  };
  const ctx: ApplyContext = {
    tx: fake.db as unknown as Prisma.TransactionClient,
    userId: USER,
    now: NOW,
    today,
    userKey,
    importing: false,
  };
  const push = async (raw: object): Promise<ApplyOutcome | string> => {
    const prepared = APPLIER_BY_TYPE.get(
      (raw as { type: string }).type,
    )!.prepare(raw);
    if ('invalid' in prepared) return prepared.invalid;
    return prepared.apply(ctx);
  };
  const pull = (type: string, source = userKey): Promise<PulledRow[]> =>
    APPLIER_BY_TYPE.get(type)!.load(ctx.tx, USER, [], source);
  return { ...fake, key, push, pull, keyLoads: () => keyLoads };
}

const OK = { ok: true };
const refused = (reason: string) => ({ ok: false, reason });
const bytesOf = (v: unknown) => Buffer.from(v as Uint8Array).toString('latin1');

describe('prayerPoint', () => {
  const point = (data: object = {}) => ({
    type: 'prayerPoint',
    op: 'upsert',
    data: {
      id: 'p1',
      text: 'Healing for my mum',
      verses: [{ ref: 'Jeremiah 30:17', suggested: true }],
      updatedAt: T(-10),
      ...data,
    },
  });
  const remove = (updatedAt: string, id = 'p1') => ({
    type: 'prayerPoint',
    op: 'delete',
    data: { id, updatedAt },
  });

  it('stores only ciphertext, with themes from the plain text, and pulls the app’s shape back', async () => {
    const s = setup();
    expect(
      await s.push(
        point({
          text: 'Provision for rent this month',
          verses: [
            { ref: 'phil 4:19', suggested: false },
            { ref: 'Psalm 23:1', suggested: true },
          ],
          createdAt: T(-60),
          answeredAt: T(-5),
          testimony: 'God paid it all',
        }),
      ),
    ).toEqual(OK);
    const row = s.points[0];
    expect(bytesOf(row.textEnc)).not.toContain('rent');
    expect(bytesOf(row.testimonyEnc)).not.toContain('paid');
    expect(s.key.decrypt(row.textEnc as Uint8Array, 'prayerPoint.text')).toBe(
      'Provision for rent this month',
    );
    // Each field has its own context.
    expect(() =>
      s.key.decrypt(
        row.textEnc as Uint8Array,
        TEXT_CONTEXT.prayerPointTestimony,
      ),
    ).toThrow(DecryptionError);
    expect(row.themes).toEqual(expect.arrayContaining(['provision']));
    expect(s.verses).toEqual([
      expect.objectContaining({ book: 'PHP', chapter: 4, verse: 19, verseEnd: null, suggested: false, position: 0 }),
      expect.objectContaining({ book: 'PSA', chapter: 23, verse: 1, suggested: true, position: 1 }),
    ]); // prettier-ignore

    const [pulled] = await s.pull('prayerPoint');
    expect(pulled.change).toEqual({
      type: 'prayerPoint',
      op: 'upsert',
      data: {
        id: 'p1',
        text: 'Provision for rent this month',
        verses: [
          { ref: 'Philippians 4:19', suggested: false },
          { ref: 'Psalm 23:1', suggested: true },
        ],
        createdAt: T(-60),
        answeredAt: T(-5),
        testimony: 'God paid it all',
        updatedAt: T(-10),
      },
    });
  });

  it('leaves out answeredAt and testimony when there are none (the app’s optional fields)', async () => {
    const s = setup();
    await s.push(point());
    const [pulled] = await s.pull('prayerPoint');
    expect(pulled.change.data).not.toHaveProperty(
      'answeredAt',
      expect.anything(),
    );
    expect(JSON.parse(JSON.stringify(pulled.change.data))).toEqual({
      id: 'p1',
      text: 'Healing for my mum',
      verses: [{ ref: 'Jeremiah 30:17', suggested: true }],
      // No createdAt sent: it is the first updatedAt.
      createdAt: T(-10),
      updatedAt: T(-10),
    });
    expect(s.points[0].testimonyEnc).toBeNull();
  });

  it('the latest updatedAt wins the whole point; themes and verses follow the text', async () => {
    const s = setup();
    await s.push(point());
    expect(s.points[0].themes).toEqual(['healing', 'family']);
    // Older edit: nothing written.
    await s.push(point({ text: 'Wisdom at work', updatedAt: T(-20) }));
    expect(s.writes()).toBe(1);
    await s.push(
      point({
        text: 'Wisdom for my new job',
        verses: [{ ref: 'James 1:5', suggested: false }],
        updatedAt: T(-1),
      }),
    );
    expect(s.points[0].themes).toEqual(
      expect.arrayContaining(['work', 'wisdom']),
    );
    expect(s.points[0].themes).not.toContain('healing');
    expect(s.verses).toEqual([
      expect.objectContaining({ book: 'JAS', chapter: 1, verse: 5 }),
    ]);
    // A verse removed on the phone is gone after its edit.
    await s.push(
      point({ text: 'Wisdom for my new job', verses: [], updatedAt: T(0) }),
    );
    expect(s.verses).toEqual([]);
  });

  it('the same change twice writes once', async () => {
    const s = setup();
    await s.push(point());
    await s.push(point());
    await s.push(remove(T(-5)));
    await s.push(remove(T(-5)));
    expect(s.writes()).toBe(2);
  });

  it('a delete leaves a tombstone with no text; an older edit can’t bring it back, a newer one can', async () => {
    const s = setup();
    await s.push(point({ testimony: 'Answered' }));
    expect(await s.push(remove(T(-5)))).toEqual(OK);
    expect(s.points[0]).toMatchObject({
      themes: [],
      testimonyEnc: null,
      deletedAt: new Date(T(-5)),
    });
    expect(
      s.key.decrypt(s.points[0].textEnc as Uint8Array, 'prayerPoint.text'),
    ).toBe('');
    expect(s.verses).toEqual([]);
    expect((await s.pull('prayerPoint'))[0].change).toEqual({
      type: 'prayerPoint',
      op: 'delete',
      data: { id: 'p1', updatedAt: T(-5) },
    });

    await s.push(point({ updatedAt: T(-6) }));
    expect(s.points[0].deletedAt).toEqual(new Date(T(-5)));
    // On a tie the delete wins.
    await s.push(point({ updatedAt: T(-5) }));
    expect(s.points[0].deletedAt).toEqual(new Date(T(-5)));
    await s.push(point({ updatedAt: T(-4) }));
    expect(s.points[0].deletedAt).toBeNull();
    expect(s.points[0].themes).toEqual(['healing', 'family']);
  });

  it('a delete for a point never seen leaves a tombstone', async () => {
    const s = setup();
    expect(await s.push(remove(T(0), 'ghost'))).toEqual(OK);
    expect(s.points[0]).toMatchObject({ id: 'ghost', deletedAt: NOW });
    expect(await s.push(point({ id: 'ghost', updatedAt: T(-1) }))).toEqual(OK);
    expect(s.points[0].deletedAt).toEqual(NOW);
  });

  it('ids are per user: another user’s point with the same id is a separate row, never touched', async () => {
    const s = setup();
    const theirs = { id: 'p1', userId: 'u2', updatedAt: new Date(0), deletedAt: null };
    s.points.push(theirs);
    expect(await s.push(point())).toEqual(OK);
    expect(await s.push(remove(T(0)))).toEqual(OK);
    expect(s.points).toHaveLength(2);
    expect(s.points[0]).toEqual(theirs);
    expect(s.points[1]).toMatchObject({ id: 'p1', userId: USER, deletedAt: NOW });
  }); // prettier-ignore

  it('refuses empty text and text that is too long', async () => {
    const s = setup();
    expect(await s.push(point({ text: '   ' }))).toBe(
      'Please write the prayer point.',
    );
    expect(await s.push(point({ text: 'x'.repeat(2001) }))).toBe(
      'Please keep it under 2000 characters.',
    );
    expect(s.writes()).toBe(0);
  });

  it('drops an unreadable or out-of-range verse and keeps the point with the rest', async () => {
    const s = setup();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(
      await s.push(point({ verses: [
        { ref: 'Hezekiah 4:1', suggested: true },
        { ref: 'John 22:1', suggested: true },
        { ref: 'Psalm 119:170–180', suggested: false },
        { ref: `John 3:16 ${'x'.repeat(80)}`, suggested: false },
        { ref: 'Genesis 1:0001', suggested: false },
        { ref: 'James 1:5', suggested: true },
      ] })),
    ).toEqual(OK);
    expect(s.points).toHaveLength(1);
    expect(s.verses).toEqual([
      expect.objectContaining({ book: 'GEN', chapter: 1, verse: 1, position: 0 }),
      expect.objectContaining({ book: 'JAS', chapter: 1, verse: 5, position: 1 }),
    ]);
    // Logged by count, never the text.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Dropped 4 '));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Hezekiah|John|Psalm/);
    warn.mockRestore();
    // A broken shape (not a reference at all) still refuses the change.
    expect(typeof (await s.push(point({ verses: [{ ref: 7, suggested: true }] })))).toBe('string');
  }); // prettier-ignore

  it('loads the key only when it writes text, and once per pull', async () => {
    const s = setup();
    await s.push(point());
    await s.push(point()); // nothing to write: no key needed
    expect(s.keyLoads()).toBe(1);
    await s.push(point({ id: 'p2' }));
    await s.push(point({ id: 'p3' }));
    const before = s.keyLoads();
    let loads = 0;
    const once = () => {
      loads++;
      return Promise.resolve(s.key);
    };
    expect(await s.pull('prayerPoint', once)).toHaveLength(3);
    expect(loads).toBe(1);
    expect(s.keyLoads()).toBe(before);
  });

  it('a row that fails to decrypt is left out of the pull and logged without its content', async () => {
    const s = setup();
    await s.push(point({ id: 'good' }));
    await s.push(point({ id: 'bad', text: 'Secret about my brother' }));
    // Another key's ciphertext (or a tampered one) in this row.
    s.points[1].textEnc = new UserKey(randomBytes(32)).encrypt(
      'x',
      'prayerPoint.text',
    );
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      const rows = await s.pull('prayerPoint');
      expect(rows.map((r) => r.change.data.id)).toEqual(['good']);
      expect(log).toHaveBeenCalledWith(
        'Left prayerPoint bad out of a pull: DecryptionError',
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('brother');
    } finally {
      log.mockRestore();
    }
  });

  it('when the user’s key itself can’t be loaded, private rows are left out (others still pull)', async () => {
    const s = setup();
    await s.push(point());
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      const rows = await s.pull('prayerPoint', () =>
        Promise.reject(new DecryptionError()),
      );
      expect(rows).toEqual([]);
      expect(log).toHaveBeenCalledWith(
        'Left 1 prayerPoint rows out of a pull: DecryptionError',
      );
    } finally {
      log.mockRestore();
    }
  });
});

describe('prayerSession', () => {
  const session = (data: object = {}) => ({
    type: 'prayerSession',
    op: 'upsert',
    data: {
      id: 'ses1',
      date: '2026-12-13',
      minutes: 15,
      points: 2,
      note: 'Be still and know',
      pointIds: ['p1', 'p2', 'nope'],
      finishedAt: T(-1),
      ...data,
    },
  });
  async function withPoints(s: ReturnType<typeof setup>) {
    for (const id of ['p1', 'p2']) {
      await s.push({
        type: 'prayerPoint',
        op: 'upsert',
        data: { id, text: 'Peace', updatedAt: T(-30) },
      });
    }
    s.points.push({ id: 'theirs', userId: 'u2' });
  }

  it('a finished session is saved encrypted and ticks Prayer on its day', async () => {
    const s = setup();
    await withPoints(s);
    expect(
      await s.push(session({ pointIds: ['p1', 'p2', 'nope', 'theirs'] })),
    ).toEqual(OK);
    const row = s.sessions[0];
    expect(bytesOf(row.noteEnc)).not.toContain('still');
    expect(s.key.decrypt(row.noteEnc as Uint8Array, 'prayerSession.note')).toBe(
      'Be still and know',
    );
    expect(row).toMatchObject({
      localDate: DAY('2026-12-13'),
      minutes: 15,
      pointCount: 2,
      finishedAt: new Date(T(-1)),
      // No startedAt sent: minutes before it finished.
      startedAt: new Date(T(-16)),
    });
    // Only this user's points that the server has are linked.
    expect(s.links.map((l) => l.pointId)).toEqual(['p1', 'p2']);
    expect(s.days).toEqual([
      expect.objectContaining({
        userId: USER,
        localDate: DAY('2026-12-13'),
        track: 'PRAYER',
        doneAt: new Date(T(-1)),
      }),
    ]);
    expect((await s.pull('prayerSession'))[0].change).toEqual({
      type: 'prayerSession',
      op: 'upsert',
      data: {
        id: 'ses1',
        date: '2026-12-13',
        minutes: 15,
        points: 2,
        note: 'Be still and know',
        pointIds: ['p1', 'p2'],
        startedAt: T(-16),
        finishedAt: T(-1),
      },
    });
  });

  it('an unfinished session ticks nothing; finishing it later ticks, and un-finishing never unticks', async () => {
    const s = setup();
    await withPoints(s);
    await s.push(
      session({ finishedAt: null, note: '', minutes: 3, pointIds: [] }),
    );
    expect(s.days).toEqual([]);
    expect(s.sessions[0].noteEnc).toBeNull();
    // Another unfinished version changes nothing.
    const before = s.writes();
    await s.push(session({ finishedAt: null, minutes: 5 }));
    expect(s.writes()).toBe(before);
    // Finishing takes the finished version.
    await s.push(session({ minutes: 20 }));
    expect(s.sessions[0]).toMatchObject({
      minutes: 20,
      finishedAt: new Date(T(-1)),
    });
    expect(s.links.map((l) => l.pointId)).toEqual(['p1', 'p2']);
    expect(s.days).toHaveLength(1);
    // An older unfinished copy from another phone: still finished, still ticked.
    await s.push(session({ finishedAt: null, minutes: 3 }));
    expect(s.sessions[0]).toMatchObject({
      minutes: 20,
      finishedAt: new Date(T(-1)),
    });
    expect(s.days).toHaveLength(1);
  });

  it('pushing a finished session twice writes nothing the second time; an existing tick is kept', async () => {
    const s = setup();
    s.days.push({
      userId: USER,
      localDate: DAY('2026-12-13'),
      track: 'PRAYER',
      doneAt: NOW,
    });
    await s.push(session());
    const after = s.writes();
    await s.push(session());
    expect(s.writes()).toBe(after);
    expect(s.days).toHaveLength(1);
  });

  it('a session before the window is saved (journal) but ticks nothing; after today + 1 is refused', async () => {
    const s = setup();
    expect(await s.push(session({ id: 'old', date: '2026-11-01' }))).toEqual(
      OK,
    );
    expect(s.sessions).toHaveLength(1);
    expect(s.days).toEqual([]);
    expect(await s.push(session({ id: 'edge', date: '2026-12-10' }))).toEqual(
      OK,
    );
    expect(s.days).toHaveLength(1);
    expect(await s.push(session({ id: 'future', date: '2026-12-15' }))).toEqual(
      refused('DATE_IN_FUTURE'),
    );
  });

  it('needs finishedAt (null while still going); another user’s session with the same id is separate', async () => {
    const s = setup();
    const noFinish: Record<string, unknown> = { ...session().data };
    delete noFinish.finishedAt;
    expect(typeof (await s.push({ ...session(), data: noFinish }))).toBe(
      'string',
    );
    s.sessions.push({ id: 'ses1', userId: 'u2' });
    expect(await s.push(session())).toEqual(OK);
    expect(s.sessions.filter((x) => x.id === 'ses1')).toHaveLength(2);
  });
});

describe('sermonNote', () => {
  const note = (data: object = {}) => ({
    type: 'sermonNote',
    op: 'upsert',
    data: {
      sermonId: 's1',
      stoodOut: 'Faith comes by hearing',
      verses: ['Romans 10:17', 'my own words'],
      action: 'Call my sister',
      updatedAt: T(-10),
      ...data,
    },
  });
  const remove = (updatedAt: string) => ({
    type: 'sermonNote',
    op: 'delete',
    data: { sermonId: 's1', updatedAt },
  });

  it('encrypts every field, verses included, and pulls the app’s shape back', async () => {
    const s = setup();
    expect(await s.push(note())).toEqual(OK);
    const row = s.notes[0];
    for (const [col, plain] of [
      ['stoodOutEnc', 'hearing'],
      ['actionEnc', 'sister'],
      ['versesEnc', 'own words'],
    ]) {
      expect(bytesOf(row[col])).not.toContain(plain);
    }
    expect(
      s.key.decrypt(row.versesEnc as Uint8Array, 'sermonNote.verses'),
    ).toBe('["Romans 10:17","my own words"]');
    expect((await s.pull('sermonNote'))[0].change).toEqual({
      type: 'sermonNote',
      op: 'upsert',
      data: {
        sermonId: 's1',
        stoodOut: 'Faith comes by hearing',
        verses: ['Romans 10:17', 'my own words'],
        action: 'Call my sister',
        updatedAt: T(-10),
      },
    });
  });

  it('empty fields are stored as nothing and come back empty', async () => {
    const s = setup();
    await s.push(note({ stoodOut: '', verses: [], action: '' }));
    expect(s.notes[0]).toMatchObject({
      stoodOutEnc: null,
      versesEnc: null,
      actionEnc: null,
    });
    expect((await s.pull('sermonNote'))[0].change.data).toMatchObject({
      stoodOut: '',
      verses: [],
      action: '',
    });
  });

  it('latest updatedAt wins; a delete wipes the text and beats older edits; same change twice writes once', async () => {
    const s = setup();
    await s.push(note());
    await s.push(note());
    await s.push(note({ action: 'older', updatedAt: T(-20) }));
    expect(s.writes()).toBe(1);
    await s.push(note({ action: 'Pray daily', updatedAt: T(-5) }));
    expect(
      s.key.decrypt(s.notes[0].actionEnc as Uint8Array, 'sermonNote.action'),
    ).toBe('Pray daily');
    await s.push(remove(T(-4)));
    expect(s.notes[0]).toMatchObject({
      stoodOutEnc: null,
      versesEnc: null,
      actionEnc: null,
      deletedAt: new Date(T(-4)),
    });
    await s.push(note({ updatedAt: T(-4) })); // tie: the delete wins
    expect(s.notes[0].deletedAt).toEqual(new Date(T(-4)));
    expect((await s.pull('sermonNote'))[0].change).toEqual({
      type: 'sermonNote',
      op: 'delete',
      data: { sermonId: 's1', updatedAt: T(-4) },
    });
    await s.push(note({ updatedAt: T(-3) }));
    expect(s.notes[0].deletedAt).toBeNull();
  });

  it('the sermon must exist', async () => {
    const s = setup();
    expect(await s.push(note({ sermonId: 'nope' }))).toEqual(
      refused('UNKNOWN_SERMON'),
    );
    expect(
      await s.push({
        ...remove(T(0)),
        data: { sermonId: 'nope', updatedAt: T(0) },
      }),
    ).toEqual(refused('UNKNOWN_SERMON'));
  });

  it('a verses value that isn’t a list of strings is left out of the pull', async () => {
    const s = setup();
    await s.push(note());
    s.notes[0].versesEnc = s.key.encrypt('{"a":1}', 'sermonNote.verses');
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      expect(await s.pull('sermonNote')).toEqual([]);
      expect(log).toHaveBeenCalledWith(
        'Left sermonNote s1 out of a pull: DecryptionError',
      );
    } finally {
      log.mockRestore();
    }
  });
});
