import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanTitle, toTitleCase } from './title-cleaner';

interface FixtureSermon {
  id: string;
  rawTitle: string;
  title: string;
  preacher: string;
  series?: string;
  part?: number;
  topic: string;
}

/** Built from lamb-app/src/data/sermons.json; see `_source` in the file. */
const fixture = JSON.parse(
  readFileSync(
    join(__dirname, '../../../test/fixtures/sermon-titles.json'),
    'utf8',
  ),
) as { sermons: FixtureSermon[] };

describe('cleanTitle', () => {
  describe('matches the app’s cleaned playlist', () => {
    it.each(fixture.sermons.map((s) => [s.rawTitle, s] as const))(
      '%s',
      (raw, expected) => {
        const cleaned = cleanTitle(raw);
        expect(cleaned.title).toBe(expected.title);
        expect(cleaned.preacher).toBe(expected.preacher);
        expect(cleaned.part).toBe(expected.part);
        // `series` needs 2+ sermons, so the candidate must at least agree.
        if (expected.series) expect(cleaned.seriesKey).toBe(expected.series);
      },
    );
  });

  it('splits title | event | preacher (the example in the handoff doc)', () => {
    expect(
      cleanTitle(
        'THE SURE MERCIES OF DAVID | WOFBEC 2026 | APOSTLE EMMANUEL IREN',
      ),
    ).toEqual({
      title: 'The Sure Mercies of David',
      event: 'WOFBEC 2026',
      preacher: 'Apostle Emmanuel Iren',
      seriesKey: 'WOFBEC 2026',
    });
  });

  it('reads "Part N" into part and the series candidate', () => {
    expect(
      cleanTitle(
        'EMOTIONAL INTELLIGENCE FOR LASTING LOVE PART 2 | APOSTLE EMMANUEL IREN',
      ),
    ).toEqual({
      title: 'Emotional Intelligence for Lasting Love Part 2',
      preacher: 'Apostle Emmanuel Iren',
      part: 2,
      seriesKey: 'Emotional Intelligence for Lasting Love',
    });
    expect(cleanTitle('GRACE PT. III | PASTOR JOHN DOE').part).toBe(3);
  });

  it('prefers the event as the series over the "Part N" title', () => {
    const c = cleanTitle(
      'THE ECONOMY OF FAITH PART 3 (UTTERANCE) | FAITH CONFERENCE ABUJA | APOSTLE EMMANUEL IREN',
    );
    expect(c).toMatchObject({
      title: 'The Economy of Faith Part 3 (Utterance)',
      part: 3,
      seriesKey: 'Faith Conference Abuja',
    });
  });

  it('treats a second part without a title like "Apostle" as the event', () => {
    expect(cleanTitle('VITAL SIGNS | DEEPER CANADA')).toEqual({
      title: 'Vital Signs',
      event: 'Deeper Canada',
      seriesKey: 'Deeper Canada',
    });
    expect(cleanTitle('WATCHMAN | PASTOR ADA OKEKE')).toEqual({
      title: 'Watchman',
      preacher: 'Pastor Ada Okeke',
    });
  });

  it('keeps titles already in mixed case and removes hashtags', () => {
    expect(
      cleanTitle('How to Pray Daily #CCI #prayer | Apostle Emmanuel Iren'),
    ).toEqual({
      title: 'How to Pray Daily',
      preacher: 'Apostle Emmanuel Iren',
    });
  });

  it('copes with extra spaces, empty parts and a bare title', () => {
    expect(cleanTitle('  ALTARS  ||  APOSTLE EMMANUEL IREN ')).toEqual({
      title: 'Altars',
      preacher: 'Apostle Emmanuel Iren',
    });
    expect(cleanTitle('COMPASS')).toEqual({ title: 'Compass' });
  });
});

describe('toTitleCase', () => {
  it.each([
    ['LOVE OUT OF SEASON', 'Love out of Season'],
    [
      'PLUG IN: FINDING YOUR PLACE IN THE MOVEMENT',
      'Plug In: Finding Your Place in the Movement',
    ],
    ['JESUS: GOD OR JUST GOOD?', 'Jesus: God or Just Good?'],
    ['FAITH CONFERENCE PH', 'Faith Conference PH'],
    ["THE AUTHORITY OF GOD'S WORD", "The Authority of God's Word"],
    ['COMM-YOU-NITY', 'Comm-You-Nity'],
    ['SILENCE OF GOD 1ST SERVICE', 'Silence of God 1st Service'],
    ['THE ORIGINAL (IMAGO DEI)', 'The Original (Imago Dei)'],
    ['WORK & DILIGENCE', 'Work & Diligence'],
    ['WHEN ZOE TAKES OVER', 'When Zoe Takes Over'],
    ['Already Mixed', 'Already Mixed'],
  ])('%s → %s', (input, output) => {
    expect(toTitleCase(input)).toBe(output);
  });
});
