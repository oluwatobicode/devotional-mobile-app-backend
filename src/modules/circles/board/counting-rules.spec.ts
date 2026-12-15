import { CircleRole, Track } from '../../../generated/prisma/client';
import {
  MAX_CIRCLE_STREAK_DAYS,
  type StreakMember,
  circleStreak,
  circleToday,
  doneForCircle,
  isCircleDayKept,
  isCounted,
  memberDetail,
  todayTrackLabels,
} from './counting-rules';
import { addDays } from '../../../common/utils/dates';

const member = (
  today: string,
  done: string[] = [],
  covered: string[] = [],
  joinedOn = '2026-01-01',
): StreakMember => ({
  today,
  joinedOn,
  done: new Set(done),
  covered: new Set(covered),
});

describe('counting rules (block 4.6)', () => {
  describe('who counts', () => {
    it('counts doers, never supporters', () => {
      expect(isCounted(CircleRole.DOER)).toBe(true);
      expect(isCounted(CircleRole.SUPPORTER)).toBe(false);
    });

    it('a cover counts as done for the circle', () => {
      expect(doneForCircle(false, true)).toBe(true);
      expect(doneForCircle(true, false)).toBe(true);
      expect(doneForCircle(false, false)).toBe(false);
    });
  });

  describe('circleToday', () => {
    it('is the earliest of the members’ todays', () => {
      expect(
        circleToday([
          member('2026-12-16'), // Lagos, past midnight
          member('2026-12-15'), // Los Angeles
        ]),
      ).toBe('2026-12-15');
      expect(circleToday([])).toBeNull();
    });
  });

  describe('isCircleDayKept', () => {
    const start = '2026-12-10';

    it('needs every counted member done or covered', () => {
      const a = member('2026-12-15', ['2026-12-14']);
      const b = member('2026-12-15', [], ['2026-12-14']);
      const c = member('2026-12-15');
      expect(isCircleDayKept([a, b], '2026-12-14', start)).toBe(true);
      expect(isCircleDayKept([a, b, c], '2026-12-14', start)).toBe(false);
    });

    it('never keeps a day before the challenge started, or with nobody to count', () => {
      const a = member('2026-12-15', ['2026-12-09']);
      expect(isCircleDayKept([a], '2026-12-09', start)).toBe(false);
      expect(isCircleDayKept([], '2026-12-12', start)).toBe(false);
    });

    it('does not need a member on days before they joined', () => {
      const old = member('2026-12-15', ['2026-12-12', '2026-12-13']);
      const late = member('2026-12-15', ['2026-12-13'], [], '2026-12-13');
      expect(isCircleDayKept([old, late], '2026-12-12', start)).toBe(true);
      expect(isCircleDayKept([old, late], '2026-12-13', start)).toBe(true);
      expect(isCircleDayKept([late], '2026-12-12', start)).toBe(false);
    });
  });

  describe('circleStreak', () => {
    const start = '2026-12-01';

    it('is 0 with no challenge or nobody counted', () => {
      expect(circleStreak([member('2026-12-15', ['2026-12-15'])], null)).toBe(
        0,
      );
      expect(circleStreak([], start)).toBe(0);
    });

    it('counts kept days ending today', () => {
      const days = ['2026-12-13', '2026-12-14', '2026-12-15'];
      expect(
        circleStreak(
          [member('2026-12-15', days), member('2026-12-15', days)],
          start,
        ),
      ).toBe(3);
    });

    it('starts from yesterday while today is not kept yet', () => {
      const a = member('2026-12-15', [
        '2026-12-13',
        '2026-12-14',
        '2026-12-15',
      ]);
      const b = member('2026-12-15', ['2026-12-13', '2026-12-14']);
      expect(circleStreak([a, b], start)).toBe(2);
    });

    it('a break ends it; a cover mends a day', () => {
      const a = member('2026-12-15', [
        '2026-12-10',
        '2026-12-11',
        '2026-12-13',
        '2026-12-14',
      ]);
      const b = member('2026-12-15', [
        '2026-12-10',
        '2026-12-11',
        '2026-12-12',
        '2026-12-13',
        '2026-12-14',
      ]);
      // a missed the 12th: the streak is the 13th and 14th.
      expect(circleStreak([a, b], start)).toBe(2);
      // Someone stood in the gap for a on the 12th: back to the 10th.
      const covered = { ...a, covered: new Set(['2026-12-12']) };
      expect(circleStreak([covered, b], start)).toBe(5);
    });

    it('missing both today and yesterday is 0', () => {
      const a = member('2026-12-15', ['2026-12-12', '2026-12-13']);
      expect(circleStreak([a], start)).toBe(0);
    });

    it('never reaches before the challenge’s first day', () => {
      const a = member('2026-12-15', [
        '2026-12-12',
        '2026-12-13',
        '2026-12-14',
        '2026-12-15',
      ]);
      expect(circleStreak([a], '2026-12-14')).toBe(2);
    });

    it('waits for the member furthest behind (time zones)', () => {
      // Lagos is on the 16th and has prayed; LA is still on the 15th and hasn't yet.
      const lagos = member('2026-12-16', [
        '2026-12-14',
        '2026-12-15',
        '2026-12-16',
      ]);
      const la = member('2026-12-15', ['2026-12-14']);
      // The circle is on the 15th (LA's): not kept yet, so 1 (the 14th), not 0.
      expect(circleStreak([lagos, la], start)).toBe(1);
      // LA prays on their 15th: 2.
      const laDone = { ...la, done: new Set(['2026-12-14', '2026-12-15']) };
      expect(circleStreak([lagos, laDone], start)).toBe(2);
    });

    it('stops at MAX_CIRCLE_STREAK_DAYS', () => {
      const today = '2027-12-31';
      const days = Array.from({ length: 400 }, (_, i) => addDays(today, -i));
      expect(circleStreak([member(today, days)], '2026-01-01')).toBe(
        MAX_CIRCLE_STREAK_DAYS,
      );
    });
  });

  describe('memberDetail', () => {
    const base = {
      role: CircleRole.DOER,
      track: Track.PRAYER,
      done: false,
      covered: false,
      coveredBy: null,
      prayedMinutes: 0,
    };

    it('uses the app’s words and nothing private', () => {
      expect(memberDetail({ ...base, done: true, prayedMinutes: 45 })).toBe(
        'Prayed 45 min',
      );
      expect(memberDetail({ ...base, done: true })).toBe('Prayed today');
      expect(memberDetail({ ...base, track: Track.BIBLE, done: true })).toBe(
        'Read today',
      );
      expect(memberDetail({ ...base, covered: true, coveredBy: 'Bisi' })).toBe(
        'Covered by Bisi',
      );
      expect(memberDetail({ ...base, covered: true })).toBe('Covered');
      expect(memberDetail(base)).toBe('');
      expect(
        memberDetail({
          ...base,
          role: CircleRole.SUPPORTER,
          done: true,
          prayedMinutes: 20,
        }),
      ).toBe('Cheering');
    });

    it('done wins over covered', () => {
      expect(
        memberDetail({
          ...base,
          done: true,
          covered: true,
          coveredBy: 'Bisi',
          prayedMinutes: 10,
        }),
      ).toBe('Prayed 10 min');
    });
  });

  describe('todayTrackLabels', () => {
    it('lists the partner’s tracks in the app’s order and words', () => {
      expect(
        todayTrackLabels(new Set([Track.PRAYER, Track.BIBLE]), 25),
      ).toEqual(['Bible', 'Prayer · 25 min']);
      expect(
        todayTrackLabels(new Set([Track.SERMONS, Track.PRAYER]), 0),
      ).toEqual(['Prayer', 'Sermons']);
      expect(todayTrackLabels(new Set(), 30)).toEqual([]);
    });
  });
});
