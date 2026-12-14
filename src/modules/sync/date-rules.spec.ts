import { ERROR } from '../../common/constants/messages.config';
import {
  FUTURE_LEEWAY_DAYS,
  MAX_DAYS_BACK,
  EARLIEST_IMPORTED_DATE,
  checkDayFor,
  checkImportedLocalDate,
  checkLocalDate,
  checkLocalDateInZone,
} from './date-rules';

const FUTURE = { ok: false, reason: ERROR.DATE_IN_FUTURE.code };
const OLD = { ok: false, reason: ERROR.DATE_TOO_OLD.code };
const INVALID = { ok: false, reason: ERROR.VALIDATION_FAILED.code };
const OK = { ok: true };

describe('checkLocalDate', () => {
  const today = '2026-12-13';

  it('uses a window of 3 days back and 1 day ahead', () => {
    expect(MAX_DAYS_BACK).toBe(3);
    expect(FUTURE_LEEWAY_DAYS).toBe(1);
  });

  it.each([
    ['2026-12-09', OLD], // 4 days back
    ['2026-12-10', OK], // 3 days back: the oldest allowed
    ['2026-12-11', OK],
    ['2026-12-12', OK],
    ['2026-12-13', OK], // today
    ['2026-12-14', OK], // tomorrow: travel leeway
    ['2026-12-15', FUTURE], // 2 days ahead
    ['2027-12-13', FUTURE],
    ['2025-12-13', OLD],
  ])('%s', (date, expected) => {
    expect(checkLocalDate(date, today)).toEqual(expected);
  });

  it('window edges across a month and a year', () => {
    expect(checkLocalDate('2026-12-29', '2027-01-01')).toEqual(OK);
    expect(checkLocalDate('2026-12-28', '2027-01-01')).toEqual(OLD);
    expect(checkLocalDate('2027-01-01', '2026-12-31')).toEqual(OK);
    expect(checkLocalDate('2027-01-02', '2026-12-31')).toEqual(FUTURE);
    expect(checkLocalDate('2028-02-27', '2028-03-01')).toEqual(OK); // leap year
    expect(checkLocalDate('2028-02-26', '2028-03-01')).toEqual(OLD);
  });

  it('rejects things that are not a calendar day', () => {
    expect(checkLocalDate('2026-02-30', today)).toEqual(INVALID);
    expect(checkLocalDate('13/12/2026', today)).toEqual(INVALID);
    expect(checkLocalDate('', today)).toEqual(INVALID);
  });
});

describe('checkLocalDateInZone', () => {
  it('Lagos: the window moves at local midnight (23:00 UTC)', () => {
    const before = new Date('2026-12-12T22:59:00Z'); // Lagos 12th, 23:59
    const after = new Date('2026-12-12T23:00:00Z'); // Lagos 13th, 00:00
    expect(checkLocalDateInZone('2026-12-13', 'Africa/Lagos', before)).toEqual(
      OK,
    );
    expect(checkLocalDateInZone('2026-12-14', 'Africa/Lagos', before)).toEqual(
      FUTURE,
    );
    expect(checkLocalDateInZone('2026-12-14', 'Africa/Lagos', after)).toEqual(
      OK,
    );
    expect(checkLocalDateInZone('2026-12-09', 'Africa/Lagos', before)).toEqual(
      OK,
    );
    expect(checkLocalDateInZone('2026-12-09', 'Africa/Lagos', after)).toEqual(
      OLD,
    );
  });

  it('London when the clocks go forward', () => {
    // 23:30 UTC on 29 March is 00:30 BST on the 30th.
    const now = new Date('2026-03-29T23:30:00Z');
    expect(checkLocalDateInZone('2026-03-31', 'Europe/London', now)).toEqual(
      OK,
    );
    expect(checkLocalDateInZone('2026-03-27', 'Europe/London', now)).toEqual(
      OK,
    );
    expect(checkLocalDateInZone('2026-03-26', 'Europe/London', now)).toEqual(
      OLD,
    );
  });

  it('London when the clocks go back', () => {
    // 23:30 UTC on 25 October is 23:30 GMT, still the 25th.
    const now = new Date('2026-10-25T23:30:00Z');
    expect(checkLocalDateInZone('2026-10-26', 'Europe/London', now)).toEqual(
      OK,
    );
    expect(checkLocalDateInZone('2026-10-27', 'Europe/London', now)).toEqual(
      FUTURE,
    );
    expect(checkLocalDateInZone('2026-10-22', 'Europe/London', now)).toEqual(
      OK,
    );
  });

  it('a user who flew west: the day ticked at home is ahead of their new today', () => {
    // Prayed just after midnight in Lagos on the 13th; the push arrives after the app has
    // switched to Los Angeles, where it is still 18:00 on the 12th.
    const now = new Date('2026-12-13T02:00:00Z');
    expect(
      checkLocalDateInZone('2026-12-13', 'America/Los_Angeles', now),
    ).toEqual(OK);
  });

  it('a user who flew east across the date line', () => {
    // Ticked on Saturday the 12th in Honolulu, landed in Auckland where it is Monday the 14th.
    const now = new Date('2026-12-13T12:00:00Z');
    expect(checkLocalDateInZone('2026-12-12', 'Pacific/Auckland', now)).toEqual(
      OK,
    );
    // ...and the other way: Auckland's 14th pushed after landing in Honolulu (the 13th).
    expect(checkLocalDateInZone('2026-12-14', 'Pacific/Honolulu', now)).toEqual(
      OK,
    );
  });

  it('the widest gap (UTC+14 to UTC-11) can be two days ahead and is rejected', () => {
    // 00:30 on the 13th in Kiritimati is 23:30 on the 11th in Pago Pago.
    const now = new Date('2026-12-12T10:30:00Z');
    expect(
      checkLocalDateInZone('2026-12-13', 'Pacific/Pago_Pago', now),
    ).toEqual(FUTURE);
    // An hour later it is the 12th in Pago Pago and the same day is fine.
    const later = new Date('2026-12-12T11:30:00Z');
    expect(
      checkLocalDateInZone('2026-12-13', 'Pacific/Pago_Pago', later),
    ).toEqual(OK);
  });
});

describe('checkImportedLocalDate (one-time upload of local history)', () => {
  const today = '2026-12-13';

  it('accepts any past day', () => {
    expect(checkImportedLocalDate('2026-12-09', today)).toEqual(OK);
    expect(checkImportedLocalDate('2024-01-01', today)).toEqual(OK);
  });

  it('still allows only one day ahead', () => {
    expect(checkImportedLocalDate('2026-12-14', today)).toEqual(OK);
    expect(checkImportedLocalDate('2026-12-15', today)).toEqual(FUTURE);
  });

  it('still rejects things that are not a calendar day', () => {
    expect(checkImportedLocalDate('2026-02-30', today)).toEqual(INVALID);
  });

  it('refuses days before 2020 (a reset phone clock)', () => {
    expect(EARLIEST_IMPORTED_DATE).toBe('2020-01-01');
    expect(checkImportedLocalDate('2020-01-01', today)).toEqual(OK);
    expect(checkImportedLocalDate('2019-12-31', today)).toEqual(OLD);
    expect(checkImportedLocalDate('1970-01-01', today)).toEqual(OLD);
  });
});

describe('checkDayFor', () => {
  const today = '2026-12-13';
  it('uses the window on a normal push and the import rules on an import', () => {
    expect(checkDayFor({ today, importing: false }, '2026-01-01')).toEqual(OLD);
    expect(checkDayFor({ today, importing: true }, '2026-01-01')).toEqual(OK);
    expect(checkDayFor({ today, importing: true }, '2026-12-15')).toEqual(
      FUTURE,
    );
  });
});
