import {
  MAX_CLOCK_AHEAD_MS,
  hasTimeTooFarAhead,
  isTooFarAhead,
  earliest,
  incomingWins,
  latest,
} from './merge';

const now = new Date('2026-12-13T10:00:00.000Z');
const at = (ms: number) => new Date(now.getTime() + ms);

describe('isTooFarAhead', () => {
  it('takes times up to 5 minutes ahead, not later ones', () => {
    expect(isTooFarAhead(at(MAX_CLOCK_AHEAD_MS), now)).toBe(false);
    expect(isTooFarAhead(at(MAX_CLOCK_AHEAD_MS + 1), now)).toBe(true);
    expect(isTooFarAhead(at(-86_400_000), now)).toBe(false);
  });
});

describe('hasTimeTooFarAhead', () => {
  it('finds a Date too far ahead anywhere in a change, however deep', () => {
    const change = (late: Date) => ({
      type: 'x',
      data: { ok: at(-1), nested: [{ at: late }, 'text', 3], none: null },
    });
    expect(hasTimeTooFarAhead(change(at(3_600_000)), now)).toBe(true);
    expect(hasTimeTooFarAhead(change(at(60_000)), now)).toBe(false);
    expect(hasTimeTooFarAhead({ s: '2099-01-01' }, now)).toBe(false);
  });
});

describe('incomingWins (latest edit wins)', () => {
  const live = (ms: number) => ({ at: at(ms), deleted: false });
  const gone = (ms: number) => ({ at: at(ms), deleted: true });

  it('newer wins, older loses', () => {
    expect(incomingWins(live(2), live(1))).toBe(true);
    expect(incomingWins(live(1), live(2))).toBe(false);
    expect(incomingWins(gone(2), live(1))).toBe(true);
    expect(incomingWins(live(1), gone(2))).toBe(false);
    expect(incomingWins(live(3), gone(2))).toBe(true);
  });

  it('on a tie only a delete over a live row wins (a tombstone is never undone by the same moment)', () => {
    expect(incomingWins(gone(1), live(1))).toBe(true);
    expect(incomingWins(live(1), gone(1))).toBe(false);
    expect(incomingWins(live(1), live(1))).toBe(false);
    expect(incomingWins(gone(1), gone(1))).toBe(false);
  });
});

describe('earliest / latest', () => {
  it('ignore a missing side', () => {
    expect(earliest(null, at(1))).toEqual(at(1));
    expect(earliest(at(2), at(1))).toEqual(at(1));
    expect(latest(at(2), null)).toEqual(at(2));
    expect(latest(at(2), at(3))).toEqual(at(3));
    expect(earliest(null, null)).toBeNull();
  });
});
