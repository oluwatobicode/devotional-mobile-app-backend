// bible shapes served from youversion (block 6.1)

export type BibleTranslation = {
  // YouVersion's Bible id, used in the chapter route
  id: number;
  // Short name to show, e.g. "NIV"
  abbreviation: string;
  name: string;
  // BCP 47 tag, e.g. "en"
  language: string;
  // Attribution the licence requires next to the text
  copyright: string;
};

export type BibleVerse = {
  number: number;
  // Last verse when the translation joins verses, e.g. 17-18
  endNumber?: number;
  text: string;
};

export type BibleChapter = {
  translation: Pick<BibleTranslation, 'id' | 'abbreviation' | 'name'>;
  book: string;
  chapter: number;
  // e.g. "John 3"
  reference: string;
  verses: BibleVerse[];
  copyright: string;
};
