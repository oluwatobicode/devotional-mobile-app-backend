import { THEME_IDS } from '../../types/themes';
import { BOOK_NAME_BY_ID } from '../sync/verse-refs';
import {
  adventSunday,
  BOOK_THEMES,
  bookName,
  CHALLENGE_THEMES,
  easterSunday,
  SERMON_TOPIC_THEMES,
  seasonOf,
  sectionOf,
  TRACK_THEMES,
} from './theme-sources';

describe('theme sources', () => {
  it('every book has themes from the fixed list', () => {
    expect(Object.keys(BOOK_THEMES).sort()).toEqual(
      [...BOOK_NAME_BY_ID.keys()].sort(),
    );
    const all = [
      ...Object.values(BOOK_THEMES),
      ...Object.values(SERMON_TOPIC_THEMES),
      ...Object.values(CHALLENGE_THEMES),
      ...Object.values(TRACK_THEMES),
    ].flat();
    for (const t of all) expect(THEME_IDS).toContain(t);
  });

  it('§12.3 examples: Psalms, Proverbs, James, finance, family, the challenges', () => {
    expect(BOOK_THEMES.PSA).toEqual(['comfort', 'praise']);
    expect(BOOK_THEMES.PRO).toContain('wisdom');
    expect(BOOK_THEMES.JAS).toEqual(['faith', 'obedience']);
    expect(SERMON_TOPIC_THEMES.FINANCE).toEqual(['provision', 'work']);
    expect(SERMON_TOPIC_THEMES.FAMILY).toEqual(['family', 'marriage']);
    expect(CHALLENGE_THEMES['prayer-21']).toEqual(['faith', 'strength']);
    expect(CHALLENGE_THEMES['thanks-40']).toContain('thanksgiving');
  });

  it('sections follow the app’s groups', () => {
    expect(sectionOf('GEN')).toBe('law');
    expect(sectionOf('DEU')).toBe('law');
    expect(sectionOf('JOS')).toBe('history');
    expect(sectionOf('PSA')).toBe('poetry');
    expect(sectionOf('LAM')).toBe('major-prophets');
    expect(sectionOf('MAL')).toBe('minor-prophets');
    expect(sectionOf('JHN')).toBe('gospels');
    expect(sectionOf('ACT')).toBe('acts');
    expect(sectionOf('PHM')).toBe('pauls-letters');
    expect(sectionOf('HEB')).toBe('other-letters');
    expect(sectionOf('REV')).toBe('revelation');
    expect(sectionOf('XYZ')).toBeNull();
    expect(bookName('1CO')).toBe('1 Corinthians');
  });

  it('easter and advent sunday on known dates', () => {
    expect(easterSunday(2025)).toBe('2025-04-20');
    expect(easterSunday(2026)).toBe('2026-04-05');
    expect(easterSunday(2027)).toBe('2027-03-28');
    expect(easterSunday(2038)).toBe('2038-04-25');
    expect(adventSunday(2026)).toBe('2026-11-29');
    expect(adventSunday(2022)).toBe('2022-11-27');
    expect(adventSunday(2027)).toBe('2027-11-28');
  });

  it('seasons: advent to christmas eve, palm sunday to a week after easter, 31 dec to 7 jan', () => {
    expect(seasonOf('2026-11-28')).toBeNull();
    expect(seasonOf('2026-11-29')).toBe('advent');
    expect(seasonOf('2026-12-24')).toBe('advent');
    expect(seasonOf('2026-12-25')).toBeNull();
    expect(seasonOf('2026-12-31')).toBe('new-year');
    expect(seasonOf('2027-01-07')).toBe('new-year');
    expect(seasonOf('2027-01-08')).toBeNull();
    expect(seasonOf('2026-03-28')).toBeNull();
    expect(seasonOf('2026-03-29')).toBe('easter');
    expect(seasonOf('2026-04-12')).toBe('easter');
    expect(seasonOf('2026-04-13')).toBeNull();
    expect(seasonOf('2026-06-16')).toBeNull();
  });
});
