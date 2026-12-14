import type { Sermon as SermonRow } from '../../generated/prisma/client';
import type { Sermon, TopicId } from '../../types/sermon.types';

export type SermonFields = Pick<
  SermonRow,
  | 'id'
  | 'title'
  | 'durationSec'
  | 'preacher'
  | 'series'
  | 'part'
  | 'topic'
  | 'publishedAt'
>;

export const SERMON_SELECT = {
  id: true,
  title: true,
  durationSec: true,
  preacher: true,
  series: true,
  part: true,
  topic: true,
  publishedAt: true,
} as const satisfies Record<keyof SermonFields, true>;

export function toSermon(row: SermonFields): Sermon {
  return {
    id: row.id,
    title: row.title,
    duration: row.durationSec,
    ...(row.preacher ? { preacher: row.preacher } : {}),
    ...(row.series ? { series: row.series } : {}),
    ...(row.part != null ? { part: row.part } : {}),
    ...(row.topic ? { topic: row.topic.toLowerCase() as TopicId } : {}),
    publishedAt: row.publishedAt.toISOString(),
  };
}
