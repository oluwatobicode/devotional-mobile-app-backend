import { z } from 'zod';
import { CHAPTERS_BY_BOOK, isBook } from '../../sync/bible-books';

// `GET /v1/bible/:translation/:book/:chapter`
export const chapterParamsSchema = z
  .object({
    translation: z
      .string()
      .regex(
        /^[1-9]\d{0,8}$/,
        'Please send the translation id from /bible/translations.',
      )
      .transform(Number),
    book: z
      .string()
      .transform((b) => b.toUpperCase())
      .refine(isBook, 'Please send the book as a USFM code, like JHN.'),
    chapter: z
      .string()
      .regex(/^[1-9]\d{0,2}$/, 'Please send the chapter as a number.')
      .transform(Number),
  })
  .refine((p) => p.chapter <= (CHAPTERS_BY_BOOK[p.book] ?? 0), {
    message: 'That book doesn’t have that many chapters.',
    path: ['chapter'],
  });

export type ChapterParams = z.infer<typeof chapterParamsSchema>;
