import { type SeedCounts, sameColumns } from '../../common/utils/seed-upsert';
import type { PrismaClient } from '../../generated/prisma/client';
import { challengeColumns } from './challenge.mapper';
import { challengeFileSchema } from './dto/challenge.dto';

/**
 * Upserts the challenges from prisma/data/challenges.json (the app's `challenges`, as is): every
 * field is applied, `sortOrder` is the position in the file and `track` follows the kind
 * (`trackForKind`). A challenge whose fields already match isn't written. Never deletes: circles
 * and church challenges point at these rows.
 *
 * Staff edits win (block 5.3): a challenge changed in the admin panel (`editedAt` set) is left
 * as it is and counted as `kept`. To hand it back to the file, clear its `editedAt`.
 */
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
