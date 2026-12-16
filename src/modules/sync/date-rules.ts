import { ERROR } from '../../common/constants/messages.config';
import {
  type LocalDate,
  daysBetween,
  isLocalDate,
  localToday,
} from '../../common/utils/dates';

// phone may be one day ahead (travel east)
export const FUTURE_LEEWAY_DAYS = 1;

// offline phones get 3 days to sync; no rebuilding a lost streak
export const MAX_DAYS_BACK = 3;

export type DateRejection =
  | typeof ERROR.DATE_IN_FUTURE.code
  | typeof ERROR.DATE_TOO_OLD.code
  | typeof ERROR.VALIDATION_FAILED.code;

export type DateCheck = { ok: true } | { ok: false; reason: DateRejection };

const OK: DateCheck = { ok: true };

// accept today - 3 to today + 1
export function checkLocalDate(date: string, today: LocalDate): DateCheck {
  if (!isLocalDate(date)) {
    return { ok: false, reason: ERROR.VALIDATION_FAILED.code };
  }
  const offset = daysBetween(today, date);
  if (offset > FUTURE_LEEWAY_DAYS) {
    return { ok: false, reason: ERROR.DATE_IN_FUTURE.code };
  }
  if (offset < -MAX_DAYS_BACK) {
    return { ok: false, reason: ERROR.DATE_TOO_OLD.code };
  }
  return OK;
}

// Same as `checkLocalDate`, working out today from the user's time zone.
export function checkLocalDateInZone(
  date: string,
  timeZone: string,
  now: Date = new Date(),
): DateCheck {
  return checkLocalDate(date, localToday(timeZone, now));
}

// earliest day the import takes; earlier means a reset phone clock
export const EARLIEST_IMPORTED_DATE = '2020-01-01';

// import: no 3-day limit, but not before the earliest date or after today + 1
export function checkImportedLocalDate(
  date: string,
  today: LocalDate,
): DateCheck {
  if (!isLocalDate(date)) {
    return { ok: false, reason: ERROR.VALIDATION_FAILED.code };
  }
  if (daysBetween(today, date) > FUTURE_LEEWAY_DAYS) {
    return { ok: false, reason: ERROR.DATE_IN_FUTURE.code };
  }
  if (date < EARLIEST_IMPORTED_DATE) {
    return { ok: false, reason: ERROR.DATE_TOO_OLD.code };
  }
  return OK;
}

// date rule for streak days: 3-day window, or import rules on first upload
export function checkDayFor(
  { today, importing }: { today: LocalDate; importing: boolean },
  date: string,
): DateCheck {
  return importing
    ? checkImportedLocalDate(date, today)
    : checkLocalDate(date, today);
}
