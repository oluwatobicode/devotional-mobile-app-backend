/**
 * Reading plan shapes the app reads. Must match `ReadingPlan` and `PlanDay` in
 * lamb-app/src/lib/plans.ts (the app's bundled src/data/reading-plans.json).
 */

export type PlanDay = {
  book: string;
  from: number;
  to?: number;
  title: string;
};

export type ReadingPlan = {
  id: string;
  title: string;
  /** "book" | "leaf" | "star" | "heart" | "fire" */
  icon: string;
  /** A theme colour key ("track-bible") */
  color: string;
  darkText?: boolean;
  /** "green" | "blue" | "purple" | "orange" */
  tone: string;
  summary: string;
  description: string;
  minutes: number;
  readers?: number;
  meta?: string;
  tag?: string;
  /** The challenge id this plan goes with ("gospels-30") */
  challenge?: string;
  days: PlanDay[];
};
