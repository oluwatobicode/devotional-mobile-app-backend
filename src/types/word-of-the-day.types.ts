// personal word of the day shapes (block 6.3)

// GET /v1/me/word-of-the-day
export interface WordOfTheDayView {
  // the user's local day, YYYY-MM-DD
  date: string;
  // send back with feedback
  verseId: string;
  // display text, e.g. "Philippians 4:13", "Lamentations 3:22–23"
  ref: string;
  // USFM code
  book: string;
  chapter: number;
  verse: number;
  verseEnd: number | null;
  text: string;
  translation: 'KJV';
  thought: string;
  // why this verse; null for the shared list
  reason: string | null;
  // personal pick, or the shared list everyone gets that day
  source: 'personal' | 'shared';
}

export const WORD_FEEDBACK_KINDS = [
  'spoke_to_me',
  'saved',
  'shared',
  'skipped',
] as const;
export type WordFeedbackKind = (typeof WORD_FEEDBACK_KINDS)[number];
