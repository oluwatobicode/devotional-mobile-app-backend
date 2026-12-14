/**
 * Sermon shapes the app reads. Must match `Sermon` in
 * lamb-app/src/lib/sermons.ts (plus `publishedAt`, lamb-app/docs/backend.md §1.2).
 */

export const TOPIC = {
  FAITH: 'faith',
  PRAYER: 'prayer',
  PURPOSE: 'purpose',
  FAMILY: 'family',
  FINANCE: 'finance',
  PURITY: 'purity',
} as const;

export type TopicId = (typeof TOPIC)[keyof typeof TOPIC];

export const TOPIC_IDS = Object.values(TOPIC) as TopicId[];

export type Sermon = {
  id: string;
  title: string;
  duration: number;
  preacher?: string;
  series?: string;
  part?: number;
  topic?: TopicId;
  publishedAt: string;
};

export type SermonList = {
  playlistId: string;
  sermons: Sermon[];
};
