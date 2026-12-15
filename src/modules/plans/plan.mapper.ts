import type { Prisma } from '../../generated/prisma/client';
import type { PlanDay, ReadingPlan } from '../../types/plan.types';

export const PLAN_SELECT = {
  id: true,
  title: true,
  icon: true,
  color: true,
  darkText: true,
  tone: true,
  summary: true,
  description: true,
  minutes: true,
  readers: true,
  meta: true,
  tag: true,
  challenge: true,
  days: true,
} as const satisfies Prisma.ReadingPlanSelect;

type PlanRow = Prisma.ReadingPlanGetPayload<{ select: typeof PLAN_SELECT }>;

/** Postgres jsonb reorders keys; send each day in the app's order. */
function toPlanDay({ book, from, to, title }: PlanDay): PlanDay {
  return to === undefined ? { book, from, title } : { book, from, to, title };
}

/** A stored plan in the app's shape: optional fields left out when empty, as in the app's file. */
export function toReadingPlan(row: PlanRow): ReadingPlan {
  return {
    id: row.id,
    title: row.title,
    icon: row.icon,
    color: row.color,
    ...(row.darkText !== null && { darkText: row.darkText }),
    tone: row.tone,
    summary: row.summary,
    description: row.description,
    minutes: row.minutes,
    ...(row.readers !== null && { readers: row.readers }),
    ...(row.meta !== null && { meta: row.meta }),
    ...(row.tag !== null && { tag: row.tag }),
    ...(row.challenge !== null && { challenge: row.challenge }),
    days: (row.days as PlanDay[]).map(toPlanDay),
  };
}

/** The columns the seed owns for one plan (`hidden` is staff's and never set by the seed). */
export function planColumns(plan: ReadingPlan, sortOrder: number) {
  return {
    title: plan.title,
    icon: plan.icon,
    color: plan.color,
    darkText: plan.darkText ?? null,
    tone: plan.tone,
    summary: plan.summary,
    description: plan.description,
    minutes: plan.minutes,
    readers: plan.readers ?? null,
    meta: plan.meta ?? null,
    tag: plan.tag ?? null,
    challenge: plan.challenge ?? null,
    days: plan.days.map(toPlanDay),
    sortOrder,
  };
}
