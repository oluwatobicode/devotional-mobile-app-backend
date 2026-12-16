// reading plan shapes; must match the app's lib/plans.ts

export type PlanDay = {
  book: string;
  from: number;
  to?: number;
  title: string;
};

export type ReadingPlan = {
  id: string;
  title: string;
  // "book" | "leaf" | "star" | "heart" | "fire"
  icon: string;
  // A theme colour key ("track-bible")
  color: string;
  darkText?: boolean;
  // "green" | "blue" | "purple" | "orange"
  tone: string;
  summary: string;
  description: string;
  minutes: number;
  readers?: number;
  meta?: string;
  tag?: string;
  // The challenge id this plan goes with ("gospels-30")
  challenge?: string;
  days: PlanDay[];
};
