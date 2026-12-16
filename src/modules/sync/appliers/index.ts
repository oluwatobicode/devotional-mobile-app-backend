import { z } from 'zod';
import type { RegisteredApplier } from './applier';
import {
  biblePosition,
  biblePositionChangeSchema,
} from './bible-position.applier';
import { bookmark, bookmarkChangeSchema } from './bookmark.applier';
import { chapterRead, chapterReadChangeSchema } from './chapter-read.applier';
import { dayTrack, dayTrackChangeSchema } from './day-track.applier';
import { graceDay, graceDayChangeSchema } from './grace-day.applier';
import { highlight, highlightChangeSchema } from './highlight.applier';
import { inboxItem, inboxItemChangeSchema } from './inbox-item.applier';
import { milestone, milestoneChangeSchema } from './milestone.applier';
import {
  planProgress,
  planProgressChangeSchema,
} from './plan-progress.applier';
import { prayerPoint, prayerPointChangeSchema } from './prayer-point.applier';
import {
  prayerSession,
  prayerSessionChangeSchema,
} from './prayer-session.applier';
import { preferences, preferencesChangeSchema } from './preferences.applier';
import { sermonNote, sermonNoteChangeSchema } from './sermon-note.applier';
import {
  sermonProgress,
  sermonProgressChangeSchema,
} from './sermon-progress.applier';

// every sync change type; push looks types up here, pull reads every table
export const APPLIERS: readonly RegisteredApplier[] = [
  preferences,
  dayTrack,
  graceDay,
  milestone,
  chapterRead,
  biblePosition,
  highlight,
  bookmark,
  sermonProgress,
  planProgress,
  inboxItem,
  // Private: text encrypted with the user's key (block 3.4b).
  prayerPoint,
  prayerSession,
  sermonNote,
];

export const APPLIER_BY_TYPE: ReadonlyMap<string, RegisteredApplier> = new Map(
  APPLIERS.map((a) => [a.type, a]),
);

// One pushed change: a union on `type` (the same schemas the appliers use).
export const syncChangeSchema = z.discriminatedUnion('type', [
  preferencesChangeSchema,
  dayTrackChangeSchema,
  graceDayChangeSchema,
  milestoneChangeSchema,
  chapterReadChangeSchema,
  biblePositionChangeSchema,
  highlightChangeSchema,
  bookmarkChangeSchema,
  sermonProgressChangeSchema,
  planProgressChangeSchema,
  inboxItemChangeSchema,
  prayerPointChangeSchema,
  prayerSessionChangeSchema,
  sermonNoteChangeSchema,
]);
export type SyncChange = z.output<typeof syncChangeSchema>;
