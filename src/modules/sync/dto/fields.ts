import { z } from 'zod';
import { isLocalDate } from '../../../common/utils/dates';
import { HighlightColor, Track } from '../../../generated/prisma/client';
import { MAX_VERSE, isBook, isChapterOf } from '../bible-books';

/** Zod fields shared by the sync change schemas. Names and values follow the app. */

/** A local calendar day, `YYYY-MM-DD` (a real date). */
export const localDateField = z
  .string()
  .refine(isLocalDate, 'Please use a date like 2026-12-13.');

/** An ISO 8601 time from the phone (`2026-12-13T07:30:00.000Z`), as a `Date`. */
export const timeField = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));

/** An id made on the phone (a UUID, or the app's `String(Date.now())`). */
export const clientIdField = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'That id isn’t valid.');

/** Text the user wrote (encrypted before it is saved), at most `max` characters. */
export const textField = (max: number) =>
  z.string().max(max, `Please keep it under ${max} characters.`);

/** The app's track ids. */
export const TRACK_IDS = ['bible', 'prayer', 'sermons'] as const;
export type TrackId = (typeof TRACK_IDS)[number];
export const trackField = z.enum(TRACK_IDS);

export const TRACK_TO_DB: Record<TrackId, Track> = {
  bible: Track.BIBLE,
  prayer: Track.PRAYER,
  sermons: Track.SERMONS,
};
export const TRACK_FROM_DB: Record<Track, TrackId> = {
  BIBLE: 'bible',
  PRAYER: 'prayer',
  SERMONS: 'sermons',
};

/** The app's highlight colours (`HIGHLIGHT_COLORS` in lamb-app/src/lib/bible.ts). */
export const HIGHLIGHT_COLOR_IDS = [
  'tint-prayer',
  'tint-green',
  'tint-bible',
  'tint-sermon',
] as const;
export type HighlightColorId = (typeof HIGHLIGHT_COLOR_IDS)[number];
export const highlightColorField = z.enum(HIGHLIGHT_COLOR_IDS);

export const COLOR_TO_DB: Record<HighlightColorId, HighlightColor> = {
  'tint-prayer': HighlightColor.TINT_PRAYER,
  'tint-green': HighlightColor.TINT_GREEN,
  'tint-bible': HighlightColor.TINT_BIBLE,
  'tint-sermon': HighlightColor.TINT_SERMON,
};
export const COLOR_FROM_DB: Record<HighlightColor, HighlightColorId> = {
  TINT_PRAYER: 'tint-prayer',
  TINT_GREEN: 'tint-green',
  TINT_BIBLE: 'tint-bible',
  TINT_SERMON: 'tint-sermon',
};

/** A USFM book code (`GEN`, `JHN`, `1CO`). */
export const bookField = z.string().refine(isBook, 'That book isn’t known.');
const chapterField = z.number().int().min(1).max(150);

/** `{ book, chapter }` with the chapter checked against the book. */
export const chapterRefShape = { book: bookField, chapter: chapterField };
export const chapterRefCheck = (
  value: { book: string; chapter: number },
  ctx: z.RefinementCtx,
): void => {
  if (isBook(value.book) && !isChapterOf(value.book, value.chapter)) {
    ctx.addIssue({
      code: 'custom',
      message: 'That chapter isn’t in this book.',
      path: ['chapter'],
    });
  }
};

/** `{ book, chapter, verse }`, as the app's `VerseRef`. */
export const verseRefShape = {
  ...chapterRefShape,
  verse: z.number().int().min(1).max(MAX_VERSE),
};
