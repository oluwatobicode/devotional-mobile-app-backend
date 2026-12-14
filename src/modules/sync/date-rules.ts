import { ERROR } from '../../common/constants/messages.config';
import {
  type LocalDate,
  daysBetween,
  isLocalDate,
  localToday,
} from '../../common/utils/dates';

/** A phone may be up to one day ahead of the user's time zone (they flew east, or crossed the date line). */
export const FUTURE_LEEWAY_DAYS = 1;

/** Offline phones get this many days to sync; older days can't be added (no rebuilding a lost streak). */
export const MAX_DAYS_BACK = 3;

export type DateRejection =
  | typeof ERROR.DATE_IN_FUTURE.code
  | typeof ERROR.DATE_TOO_OLD.code
  | typeof ERROR.VALIDATION_FAILED.code;

export type DateCheck = { ok: true } | { ok: false; reason: DateRejection };

const OK: DateCheck = { ok: true };

/**
 * Is `date` (the phone's local day) acceptable when the user's today is `today`?
 * Accepted from `today - 3` to `today + 1`, both ends included.
 */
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

/** Same as `checkLocalDate`, working out today from the user's time zone. */
export function checkLocalDateInZone(
  date: string,
  timeZone: string,
  now: Date = new Date(),
): DateCheck {
  return checkLocalDate(date, localToday(timeZone, now));
}

/**
 * The earliest day the one-time upload takes. Lamba (first built in December 2026) can't hold
 * real history before this; an earlier day comes from a phone clock that was reset (1970,
 * 2000, …) or a hand-made request. A fixed date rather than "the first release" so the rule
 * doesn't depend on when the app shipped and older test builds' data still uploads.
 */
export const EARLIEST_IMPORTED_DATE = '2020-01-01';

/**
 * For the one-time upload of a phone's existing history (block 3.5): no 3-day limit back, but
 * nothing before `EARLIEST_IMPORTED_DATE` (`DATE_TOO_OLD`) and still nothing after today + 1.
 */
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

/**
 * The date rule for a day that counts towards the streak (a `dayTrack`, a `graceDay`, a
 * session's Prayer tick) in this push: the 3-day window, or the import rules during the first
 * sign-in upload.
 */
export function checkDayFor(
  { today, importing }: { today: LocalDate; importing: boolean },
  date: string,
): DateCheck {
  return importing
    ? checkImportedLocalDate(date, today)
    : checkLocalDate(date, today);
}
