/**
 * What the admin panel's content area reads (block 5.3, `/v1/admin/…`).
 * Staff-facing only: the app never sees these shapes.
 */
import type { AppStatusSetting } from '../modules/app-status/dto/app-status.dto';
import type { ChallengeTemplate } from './challenge.types';
import type { ReadingPlan } from './plan.types';
import type { TopicId } from './sermon.types';

/** One page of a list, newest or first-in-order first. */
export interface AdminPage<T> {
  items: T[];
  /** Pass as `cursor` for the next page; `null` on the last page. */
  nextCursor: string | null;
}

/** Who set a sermon field: the sync (`auto`) or staff (`admin`, never overwritten by the sync). */
export type FieldSource = 'auto' | 'admin';

export interface AdminSermon {
  id: string;
  title: string;
  rawTitle: string;
  /** Seconds */
  duration: number;
  preacher: string | null;
  series: string | null;
  part: number | null;
  topic: TopicId | null;
  sources: { topic: FieldSource; preacher: FieldSource; series: FieldSource };
  publishedAt: string;
  hidden: boolean;
  embeddable: boolean;
  /** Left the playlist */
  removedAt: string | null;
  /** In the app's list: not hidden, not removed, embeddable. */
  visible: boolean;
  updatedAt: string;
}

export interface AdminSermonSyncRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  added: number;
  updated: number;
  removed: number;
  error: string | null;
  /** `running` (no finish yet), `ok` or `failed` */
  status: 'running' | 'ok' | 'failed';
}

/** `POST /admin/sermon-sync-runs`, `POST /admin/engagement/run`. */
export interface QueuedJob {
  /** false when a run-now job was already waiting or running (nothing new added). */
  queued: boolean;
  jobId: string;
}

/** `GET/PUT /admin/settings/today_sermon`. */
export interface AdminTodaySermon {
  /** The pick, or null when the app's daily cycle is used. */
  pick: {
    sermonId: string;
    /** Only on this local day; null = until cleared. */
    date: string | null;
    /** The picked sermon, or null when it no longer exists. */
    sermon: AdminSermon | null;
  } | null;
  updatedAt: string | null;
}

export interface AdminChallenge extends ChallengeTemplate {
  track: 'BIBLE' | 'PRAYER' | 'SERMONS';
  sortOrder: number;
  featuredFrom: string | null;
  featuredTo: string | null;
  /** Featured today (Lagos). */
  featured: boolean;
  /** Circles using it. */
  circleCount: number;
  editedAt: string | null;
  updatedAt: string;
}

export interface AdminPlan extends ReadingPlan {
  sortOrder: number;
  hidden: boolean;
  /** People on the plan now (progress not left). */
  activeCount: number;
  /** Progress rows of any kind (incl. people who left); > 0 means the plan can't be deleted. */
  progressCount: number;
  editedAt: string | null;
  updatedAt: string;
}

export type VerseStatusId = 'DRAFT' | 'APPROVED' | 'RETIRED';

export interface VerseFeedbackCounts {
  SPOKE_TO_ME: number;
  SAVED: number;
  SHARED: number;
  SKIPPED: number;
}

export interface AdminVerse {
  id: string;
  book: string;
  chapter: number;
  verse: number;
  verseEnd: number | null;
  text: string;
  thought: string;
  themes: string[];
  seasons: string[];
  status: VerseStatusId;
  reviewedBy: string | null;
  reviewedAt: string | null;
  updatedAt: string;
  /** Times it was someone's word of the day. */
  picks: number;
  feedback: VerseFeedbackCounts;
}

export interface AdminVerseStats {
  total: number;
  byStatus: Record<VerseStatusId, number>;
  picks: { total: number; last30Days: number };
  feedback: VerseFeedbackCounts;
  /** SPOKE_TO_ME ÷ picks, 0–1; null before any pick. */
  spokeToMeRate: number | null;
}

/** `GET/PUT /admin/settings/app_status`. */
export interface AdminAppStatus {
  value: AppStatusSetting;
  updatedAt: string | null;
  updatedById: string | null;
}
