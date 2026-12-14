import type { SermonTopic } from '../../generated/prisma/enums';
import { cleanTitle } from './title-cleaner';
import { guessTopic } from './topic-guesser';
import type { YoutubeVideo } from './youtube.provider';

/**
 * Pure rules behind the sermon sync (docs/backend.md §10, steps 3, 4 and 7).
 * No I/O, so they are unit tested directly.
 */

/**
 * A Short is under a minute, or tagged #shorts (title or description, any
 * case) and no longer than YouTube's 3-minute Shorts limit. A long sermon
 * whose description mentions #shorts is kept.
 */
export const MIN_SERMON_SECONDS = 60;
export const MAX_SHORT_SECONDS = 180;

export type SkipReason = 'private' | 'short' | 'live';

/** Why a video is left out of the sermon list, or null to keep it. */
export function skipReason(video: YoutubeVideo): SkipReason | null {
  if (video.privacyStatus === 'private') return 'private';
  if (video.liveBroadcastContent && video.liveBroadcastContent !== 'none') {
    return 'live';
  }
  if (video.durationSec < MIN_SERMON_SECONDS) return 'short';
  if (
    video.durationSec <= MAX_SHORT_SECONDS &&
    /#shorts\b/i.test(`${video.title} ${video.description}`)
  ) {
    return 'short';
  }
  return null;
}

/** What the sync wants a Sermon row to look like. */
export interface SermonRow {
  id: string;
  rawTitle: string;
  title: string;
  preacher: string | null;
  series: string | null;
  part: number | null;
  topic: SermonTopic;
  durationSec: number;
  publishedAt: Date;
  embeddable: boolean;
}

export interface BuildResult {
  rows: SermonRow[];
  skipped: Record<SkipReason, number>;
}

export interface BuildOptions {
  /** Sermons an admin hid (known at sync time): not counted towards a series. */
  hiddenIds?: ReadonlySet<string>;
}

/**
 * Videos → sermon rows. Skips private, live and Shorts; keeps non-embeddable
 * ones (flagged). `series` is only set when 2 or more sermons the app will
 * see share it: embeddable, and not hidden by an admin when the sync runs.
 */
export function buildSermonRows(
  videos: YoutubeVideo[],
  { hiddenIds = new Set<string>() }: BuildOptions = {},
): BuildResult {
  const skipped: Record<SkipReason, number> = { private: 0, short: 0, live: 0 };
  const kept: Array<{
    video: YoutubeVideo;
    cleaned: ReturnType<typeof cleanTitle>;
  }> = [];

  for (const video of videos) {
    const reason = skipReason(video);
    if (reason) {
      skipped[reason]++;
      continue;
    }
    kept.push({ video, cleaned: cleanTitle(video.title) });
  }

  const seriesCount = new Map<string, number>();
  for (const { video, cleaned } of kept) {
    if (!video.embeddable || hiddenIds.has(video.id)) continue;
    if (cleaned.seriesKey) {
      seriesCount.set(
        cleaned.seriesKey,
        (seriesCount.get(cleaned.seriesKey) ?? 0) + 1,
      );
    }
  }

  const rows = kept.map(({ video, cleaned }): SermonRow => {
    const series =
      cleaned.seriesKey && (seriesCount.get(cleaned.seriesKey) ?? 0) >= 2
        ? cleaned.seriesKey
        : null;
    return {
      id: video.id,
      rawTitle: video.title,
      title: cleaned.title,
      preacher: cleaned.preacher ?? null,
      series,
      part: cleaned.part ?? null,
      topic: guessTopic(cleaned.title).toUpperCase() as SermonTopic,
      durationSec: video.durationSec,
      publishedAt: new Date(video.publishedAt),
      embeddable: video.embeddable,
    };
  });

  return { rows, skipped };
}
