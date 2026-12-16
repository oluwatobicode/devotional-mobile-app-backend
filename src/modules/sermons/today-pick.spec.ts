import { pickedSermonId } from './sermons.service';

describe("today's sermon pick (AppSetting today_sermon)", () => {
  it('a bare id (before 5.3) holds every day', () => {
    expect(pickedSermonId('abc', '2026-12-15')).toBe('abc');
  });

  it('{ id } and { id, date: null } hold until cleared', () => {
    expect(pickedSermonId({ id: 'abc' }, '2026-12-15')).toBe('abc');
    expect(pickedSermonId({ id: 'abc', date: null }, '2027-01-01')).toBe('abc');
  });

  it('{ id, date } holds only on that local day', () => {
    const value = { id: 'abc', date: '2026-12-15' };
    expect(pickedSermonId(value, '2026-12-15')).toBe('abc');
    expect(pickedSermonId(value, '2026-12-16')).toBeUndefined();
    expect(pickedSermonId(value, '2026-12-14')).toBeUndefined();
  });

  it('anything else is no pick', () => {
    for (const value of [null, undefined, '', 3, [], {}, { id: '' }, ['abc']]) {
      expect(pickedSermonId(value, '2026-12-15')).toBeUndefined();
    }
  });
});
