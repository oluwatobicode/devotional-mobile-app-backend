import { type SeedCounts, sameColumns } from '../../common/utils/seed-upsert';
import type { PrismaClient } from '../../generated/prisma/client';
import { readingPlanFileSchema } from './dto/reading-plan.dto';
import { planColumns } from './plan.mapper';

/**
 * Upserts the reading plans from prisma/data/reading-plans.json (the app's file, as is): every
 * field the file has is applied, and `sortOrder` is the plan's position in the file. A plan whose
 * fields already match isn't written (so `updatedAt` and the ETag stay put on a re-run).
 *
 * Never deletes, never touches `hidden`: a plan dropped from the file stays (people may have
 * progress on it); staff hide it instead.
 *
 * Staff edits win (block 5.3): a plan changed in the admin panel (`editedAt` set) is left as it
 * is and counted as `kept`; the file only fills in plans that are missing. A new plan in the
 * file is still created. To hand a plan back to the file, clear its `editedAt`.
 */
export async function seedReadingPlans(
  prisma: Pick<PrismaClient, 'readingPlan'>,
  file: unknown,
): Promise<SeedCounts> {
  const plans = readingPlanFileSchema.parse(file);
  const counts: SeedCounts = {
    created: 0,
    updated: 0,
    unchanged: 0,
    kept: 0,
  };
  for (const [index, plan] of plans.entries()) {
    const data = planColumns(plan, index);
    const existing = await prisma.readingPlan.findUnique({
      where: { id: plan.id },
    });
    if (!existing) {
      await prisma.readingPlan.create({ data: { id: plan.id, ...data } });
      counts.created++;
    } else if (existing.editedAt) {
      counts.kept++;
    } else if (!sameColumns(existing, data)) {
      await prisma.readingPlan.update({ where: { id: plan.id }, data });
      counts.updated++;
    } else {
      counts.unchanged++;
    }
  }
  return counts;
}
