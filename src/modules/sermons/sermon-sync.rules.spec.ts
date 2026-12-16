import type { Sermon } from '../../generated/prisma/client';
import { buildSermonRows, skipReason } from './sermon-sync.rules';
import { changedFields } from './sermon-sync.service';
import type { YoutubeVideo } from './youtube.provider';

const video = (over: Partial<YoutubeVideo> = {}): YoutubeVideo => ({
  id: 'vid1',
  title: 'THE GRACE MESSAGE | APOSTLE EMMANUEL IREN',
  description: '',
  publishedAt: '2026-11-30T18:00:00Z',
  durationSec: 3587,
  privacyStatus: 'public',
  embeddable: true,
  liveBroadcastContent: 'none',
  ...over,
});

describe('skipReason', () => {
  it('keeps a normal public sermon', () => {
    expect(skipReason(video())).toBeNull();
  });

  it('keeps unlisted videos', () => {
    expect(skipReason(video({ privacyStatus: 'unlisted' }))).toBeNull();
  });

  it('skips private videos', () => {
    expect(skipReason(video({ privacyStatus: 'private' }))).toBe('private');
  });

  it('skips Shorts: under 60 seconds', () => {
    expect(skipReason(video({ durationSec: 59 }))).toBe('short');
    expect(skipReason(video({ durationSec: 60 }))).toBeNull();
  });

  it('skips Shorts: #shorts in the title or description, up to 3 minutes', () => {
    expect(skipReason(video({ title: 'Grace #Shorts', durationSec: 59 }))).toBe(
      'short',
    );
    expect(
      skipReason(video({ title: 'Grace #Shorts', durationSec: 120 })),
    ).toBe('short');
    expect(
      skipReason(
        video({ description: 'Clip from Sunday #SHORTS', durationSec: 180 }),
      ),
    ).toBe('short');
  });

  it('keeps a sermon over 3 minutes even when it mentions #shorts', () => {
    expect(
      skipReason(video({ title: 'Grace #shorts', durationSec: 181 })),
    ).toBeNull();
    expect(
      skipReason(
        video({
          description: 'Full service. Highlights on our #shorts channel.',
          durationSec: 3587,
        }),
      ),
    ).toBeNull();
  });

  it('keeps a 1–3 minute video without #shorts', () => {
    expect(skipReason(video({ durationSec: 60 }))).toBeNull();
    expect(skipReason(video({ durationSec: 150 }))).toBeNull();
  });

  it('skips upcoming and running live streams', () => {
    expect(skipReason(video({ liveBroadcastContent: 'upcoming' }))).toBe(
      'live',
    );
  });

  it('keeps non-embeddable videos (they are flagged instead)', () => {
    expect(skipReason(video({ embeddable: false }))).toBeNull();
  });
});

describe('buildSermonRows', () => {
  it('cleans the title, guesses the topic and flags non-embeddable videos', () => {
    const { rows } = buildSermonRows([video({ embeddable: false })]);
    expect(rows).toEqual([
      {
        id: 'vid1',
        rawTitle: 'THE GRACE MESSAGE | APOSTLE EMMANUEL IREN',
        title: 'The Grace Message',
        preacher: 'Apostle Emmanuel Iren',
        series: null,
        part: null,
        topic: 'FAITH',
        durationSec: 3587,
        publishedAt: new Date('2026-11-30T18:00:00Z'),
        embeddable: false,
      },
    ]);
  });

  it('counts what it skipped', () => {
    const { rows, skipped } = buildSermonRows([
      video({ id: 'a' }),
      video({ id: 'b', privacyStatus: 'private' }),
      video({ id: 'c', durationSec: 30 }),
      video({ id: 'd', title: 'Clip #shorts', durationSec: 120 }),
      video({ id: 'e', liveBroadcastContent: 'live' }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(['a']);
    expect(skipped).toEqual({ private: 1, short: 2, live: 1 });
  });

  it('sets series only when 2 or more sermons share it', () => {
    const { rows } = buildSermonRows([
      video({
        id: 'e1',
        title: 'VITAL SIGNS | DEEPER CANADA | APOSTLE EMMANUEL IREN',
      }),
      video({
        id: 'e2',
        title:
          'YOUR ROLE IN THE CANADA REVIVAL | DEEPER CANADA | APOSTLE EMMANUEL IREN',
      }),
      video({
        id: 'e3',
        title:
          'HOW TO BUILD A FAITH LIFE | FAITH CONFERENCE PH | APOSTLE EMMANUEL IREN',
      }),
      video({
        id: 'p1',
        title: 'WORTH YOUR SALT PART 2 | APOSTLE EMMANUEL IREN',
      }),
      video({ id: 'p2', title: 'LOVE PART 1 | APOSTLE EMMANUEL IREN' }),
      video({ id: 'p3', title: 'LOVE PART 2 | APOSTLE EMMANUEL IREN' }),
    ]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId.e1.series).toBe('Deeper Canada');
    expect(byId.e2.series).toBe('Deeper Canada');
    expect(byId.e3.series).toBeNull();
    // One "Part 2" alone is not a series, but keeps its part number.
    expect(byId.p1).toMatchObject({ series: null, part: 2 });
    expect(byId.p2).toMatchObject({ series: 'Love', part: 1 });
    expect(byId.p3).toMatchObject({ series: 'Love', part: 2 });
  });

  it('does not count non-embeddable sermons towards a series (the app never sees them)', () => {
    const { rows } = buildSermonRows([
      video({ id: 'a', title: 'ONE | DEEPER CANADA | APOSTLE EMMANUEL IREN' }),
      video({
        id: 'b',
        title: 'TWO | DEEPER CANADA | APOSTLE EMMANUEL IREN',
        embeddable: false,
      }),
      video({ id: 'c', title: 'LOVE PART 1' }),
      video({ id: 'd', title: 'LOVE PART 2', embeddable: false }),
    ]);
    expect(rows.map((r) => [r.id, r.series])).toEqual([
      ['a', null],
      ['b', null],
      ['c', null],
      ['d', null],
    ]);
  });

  it('does not count sermons an admin hid towards a series', () => {
    const videos = [
      video({ id: 'a', title: 'ONE | DEEPER CANADA | APOSTLE EMMANUEL IREN' }),
      video({ id: 'b', title: 'TWO | DEEPER CANADA | APOSTLE EMMANUEL IREN' }),
    ];
    expect(
      buildSermonRows(videos, { hiddenIds: new Set(['b']) }).rows[0].series,
    ).toBeNull();
    expect(buildSermonRows(videos).rows[0].series).toBe('Deeper Canada');
  });

  it('does not count skipped videos towards a series', () => {
    const { rows } = buildSermonRows([
      video({ id: 'a', title: 'ONE | DEEPER CANADA | APOSTLE EMMANUEL IREN' }),
      video({
        id: 'b',
        title: 'TWO | DEEPER CANADA | APOSTLE EMMANUEL IREN',
        durationSec: 20,
      }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].series).toBeNull();
  });
});

describe('changedFields', () => {
  const [row] = buildSermonRows([video()]).rows;
  const current: Sermon = {
    ...row,
    orgId: null,
    hidden: false,
    topicSource: 'AUTO',
    preacherSource: 'AUTO',
    seriesSource: 'AUTO',
    removedAt: null,
    updatedAt: new Date(),
  };

  it('returns null when nothing changed', () => {
    expect(changedFields(current, row)).toBeNull();
  });

  it('returns only the fields that changed', () => {
    expect(
      changedFields(current, { ...row, durationSec: 100, embeddable: false }),
    ).toEqual({ durationSec: 100, embeddable: false });
  });

  it('keeps a topic an admin set', () => {
    const admin = {
      ...current,
      topic: 'PURITY' as const,
      topicSource: 'ADMIN' as const,
    };
    expect(changedFields(admin, row)).toBeNull();
  });

  it('keeps a preacher, series and part an admin set (block 5.3)', () => {
    const admin = {
      ...current,
      preacher: 'Pastor Ada',
      preacherSource: 'ADMIN' as const,
      series: 'Walking by Faith',
      part: 4,
      seriesSource: 'ADMIN' as const,
    };
    expect(changedFields(admin, row)).toBeNull();
    // Only the fields staff set are kept; the rest still follow YouTube.
    expect(changedFields(admin, { ...row, durationSec: 99 })).toEqual({
      durationSec: 99,
    });
  });

  it('updates an auto preacher and series', () => {
    expect(
      changedFields(
        { ...current, preacher: 'Old', series: 'Old', part: 9 },
        row,
      ),
    ).toEqual({ preacher: row.preacher, series: row.series, part: row.part });
  });

  it('updates an auto topic', () => {
    expect(changedFields({ ...current, topic: 'PURITY' }, row)).toEqual({
      topic: 'FAITH',
    });
  });

  it('clears removedAt when a sermon comes back', () => {
    expect(changedFields({ ...current, removedAt: new Date() }, row)).toEqual({
      removedAt: null,
    });
  });
});
