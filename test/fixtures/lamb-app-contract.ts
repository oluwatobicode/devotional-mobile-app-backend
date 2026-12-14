/**
 * The app's own logic, copied as is from the app repo so tests can feed real
 * API responses into it. Keep in sync with:
 *
 * - lamb-app/src/lib/app-status.ts: AppStatusResponse, AppStatus,
 *   decideAppStatus, compareVersions
 * - lamb-app/src/lib/sermons.ts: Sermon, TopicId, TOPICS, todaysSermon
 *
 * Only the bodies are copied; imports of Expo / zustand / the bundled JSON
 * are replaced by parameters.
 */

export type AppStatusResponse = {
  minVersion: string;
  maintenance: boolean;
  message: string | null;
  storeUrl?: string;
  statusUrl?: string;
};

export type AppStatus =
  | { kind: 'ok' }
  | { kind: 'update'; current: string; required: string; storeUrl?: string }
  | { kind: 'maintenance'; message: string | null; statusUrl?: string };

/** Turns the server's answer into what to show. Maintenance wins over an update. */
export function decideAppStatus(
  res: AppStatusResponse,
  current: string,
): AppStatus {
  if (res.maintenance)
    return {
      kind: 'maintenance',
      message: res.message,
      statusUrl: res.statusUrl,
    };
  if (compareVersions(current, res.minVersion) < 0) {
    return {
      kind: 'update',
      current,
      required: res.minVersion,
      storeUrl: res.storeUrl,
    };
  }
  return { kind: 'ok' };
}

/** "1.4.2" vs "2.0.0" → negative if a is older, 0 if equal, positive if newer. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export type TopicId =
  'faith' | 'prayer' | 'purpose' | 'family' | 'finance' | 'purity';

/** The app's `Sermon`, plus `publishedAt` (lamb-app/docs/backend.md §1.2). */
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

export const APP_TOPIC_IDS: TopicId[] = [
  'faith',
  'prayer',
  'purpose',
  'family',
  'finance',
  'purity',
];

/** Keys the app's `Sermon` type allows, plus `publishedAt`. */
export const SERMON_KEYS = [
  'id',
  'title',
  'duration',
  'preacher',
  'series',
  'part',
  'topic',
  'publishedAt',
] as const;

export const REQUIRED_SERMON_KEYS = ['id', 'title', 'duration', 'publishedAt'];

/** The app's todaysSermon(), with the list passed in instead of the bundled JSON. */
export function todaysSermon<T>(sermons: T[], date = new Date()): T {
  const days = Math.floor(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000,
  );
  return sermons[days % sermons.length];
}

/** "YYYY-MM-DD" → a Date at local midnight that day (what the phone would have). */
export function localDate(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(2000, 0, 1);
  date.setFullYear(y, m - 1, d);
  return date;
}
