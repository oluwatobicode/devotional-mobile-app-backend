/**
 * Seeds the rows the API needs to run. Safe to run again:
 * - app status: an existing row is left as it is (staff may have changed it);
 * - reading plans and challenges: upserted from prisma/data/*.json, so an edited
 *   file applies; a row that already matches isn't written; nothing is deleted;
 *   a row staff changed in the admin panel (`editedAt` set, block 5.3) is kept as
 *   it is (counted as `kept`); only missing rows are added for those.
 *
 *   npx prisma db seed
 *
 * Later blocks add their own steps to main().
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import {
  APP_STATUS_SETTING_KEY,
  FALLBACK_APP_STATUS,
} from '../src/modules/app-status/dto/app-status.dto';
import { seedChallenges } from '../src/modules/challenges/challenges.seed';
import { seedReadingPlans } from '../src/modules/plans/plans.seed';

async function seedAppStatus(prisma: PrismaClient): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key: APP_STATUS_SETTING_KEY },
    create: { key: APP_STATUS_SETTING_KEY, value: { ...FALLBACK_APP_STATUS } },
    update: {},
  });
}

const readData = (file: string): unknown =>
  JSON.parse(readFileSync(join(__dirname, 'data', file), 'utf8'));

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
  try {
    await seedAppStatus(prisma);
    const plans = await seedReadingPlans(
      prisma,
      readData('reading-plans.json'),
    );
    const challenges = await seedChallenges(
      prisma,
      readData('challenges.json'),
    );
    console.log(
      `Seed done. Plans ${JSON.stringify(plans)}; challenges ${JSON.stringify(challenges)}.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
