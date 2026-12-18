import { z } from 'zod';
import { safeString } from '../../../../common/utils/no-nul';
import { THEME_IDS, type Theme } from '../../../../types/themes';
import { cursorField, limitField, searchField } from '../admin-page';

// Seasons a verse can be tied to (docs/backend.md §12.5, the season bonus).
export const VERSE_SEASONS = ['advent', 'easter', 'new-year'] as const;

// `PHP.4.13` or `LAM.3.22-23` (USFM book, chapter, verse, optional last verse).
const REF_PATTERN =
  /^([1-3A-Z][A-Z0-9]{2})\.(\d{1,3})\.(\d{1,3})(?:-(\d{1,3}))?$/;

export interface VerseRef {
  id: string;
  book: string;
  chapter: number;
  verse: number;
  verseEnd: number | null;
}

// Parses a reference; null when it isn't one. `JHN.3.16-16` is just `JHN.3.16`.
export function parseVerseRef(raw: string): VerseRef | null {
  const match = REF_PATTERN.exec(raw.trim().toUpperCase());
  if (!match) return null;
  const [, book, c, v, e] = match;
  const chapter = Number(c);
  const verse = Number(v);
  const end = e === undefined ? null : Number(e);
  if (chapter < 1 || verse < 1) return null;
  if (end !== null && end < verse) return null;
  const verseEnd = end !== null && end > verse ? end : null;
  return {
    id: `${book}.${chapter}.${verse}${verseEnd ? `-${verseEnd}` : ''}`,
    book,
    chapter,
    verse,
    verseEnd,
  };
}

const text = safeString()
  .trim()
  .min(1, 'Please add the verse text.')
  .max(2000, 'Verse text can be up to 2,000 characters.');
const thought = safeString()
  .trim()
  .max(600, 'A thought can be up to 600 characters.');
const themes = z
  .array(
    z.enum(THEME_IDS as [Theme, ...Theme[]], {
      message: `Pick themes from the list: ${THEME_IDS.join(', ')}.`,
    }),
  )
  .max(6, 'Pick up to 6 themes.')
  .transform((list) => [...new Set(list)]);
const seasons = z
  .array(
    z.enum(VERSE_SEASONS, {
      message: `Seasons are ${VERSE_SEASONS.join(', ')}.`,
    }),
  )
  .max(VERSE_SEASONS.length)
  .transform((list) => [...new Set(list)]);

// `POST /v1/admin/verses`: a new verse, as `DRAFT`.
export const adminVerseCreateSchema = z
  .object({
    ref: safeString().transform((raw, ctx) => {
      const ref = parseVerseRef(raw);
      if (!ref) {
        ctx.addIssue({
          code: 'custom',
          message: 'Write the reference like PHP.4.13 or LAM.3.22-23.',
        });
        return z.NEVER;
      }
      return ref;
    }),
    text,
    thought: thought.default(''),
    themes: themes.default([]),
    seasons: seasons.default([]),
  })
  .strict();
export type AdminVerseCreate = z.output<typeof adminVerseCreateSchema>;

// patch verse: editing an approved verse's text sends it back to DRAFT
export const adminVersePatchSchema = z
  .object({
    text: text.optional(),
    thought: thought.optional(),
    themes: themes.optional(),
    seasons: seasons.optional(),
    status: z
      .enum(['DRAFT', 'RETIRED'], {
        message: 'Status can be DRAFT or RETIRED here; use approve to approve.',
      })
      .optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Nothing to change.',
  });
export type AdminVersePatch = z.output<typeof adminVersePatchSchema>;

// approve verse: the updatedAt the reviewer saw; reviewedBy defaults to staff name
export const adminVerseApproveSchema = z.preprocess(
  (body) => body ?? {},
  z
    .object({
      expectedUpdatedAt: z.iso
        .datetime({
          offset: true,
          error: 'Send the verse’s updatedAt as you saw it (an ISO time).',
        })
        .transform((s) => new Date(s)),
      reviewedBy: safeString()
        .trim()
        .min(1)
        .max(120, 'A name can be up to 120 characters.')
        .optional(),
    })
    .strict(),
);
export type AdminVerseApprove = z.output<typeof adminVerseApproveSchema>;

// `GET /v1/admin/verses`: by reference; `q` searches the reference, text and thought.
export const adminVerseListSchema = z.object({
  status: z.enum(['DRAFT', 'APPROVED', 'RETIRED']).optional(),
  theme: z.enum(THEME_IDS as [Theme, ...Theme[]]).optional(),
  book: safeString()
    .regex(/^[1-3A-Za-z][A-Za-z0-9]{2}$/, 'Books are USFM codes, like JHN.')
    .transform((b) => b.toUpperCase())
    .optional(),
  q: searchField,
  cursor: cursorField(z.tuple([z.string().min(1).max(64)])),
  limit: limitField,
});
export type AdminVerseListQuery = z.output<typeof adminVerseListSchema>;
