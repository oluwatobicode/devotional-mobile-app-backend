import { type SeedCounts, sameColumns } from '../../common/utils/seed-upsert';
import type { PrismaClient } from '../../generated/prisma/client';
import { challengeColumns } from './challenge.mapper';
import { challengeFileSchema } from './dto/challenge.dto';

// upsert challenges from json; never deletes; staff-edited ones are kept
export async function seedChallenges(
  prisma: Pick<PrismaClient, 'challenge'>,
  file: unknown,
): Promise<SeedCounts> {
  const challenges = challengeFileSchema.parse(file);
  const counts: SeedCounts = {
    created: 0,
    updated: 0,
    unchanged: 0,
    kept: 0,
  };
  for (const [index, challenge] of challenges.entries()) {
    const data = challengeColumns(challenge, index);
    const existing = await prisma.challenge.findUnique({
      where: { id: challenge.id },
    });
    if (!existing) {
      await prisma.challenge.create({ data: { id: challenge.id, ...data } });
      counts.created++;
    } else if (existing.editedAt) {
      counts.kept++;
    } else if (!sameColumns(existing, data)) {
      await prisma.challenge.update({ where: { id: challenge.id }, data });
      counts.updated++;
    } else {
      counts.unchanged++;
    }
  }
  return counts;
}
