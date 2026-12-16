import { type SeedCounts, sameColumns } from '../../common/utils/seed-upsert';
import type { PrismaClient } from '../../generated/prisma/client';
import { readingPlanFileSchema } from './dto/reading-plan.dto';
import { planColumns } from './plan.mapper';

// upsert plans from file; never deletes or touches hidden; staff edits win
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
