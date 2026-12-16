// Seeds what the API needs; safe to rerun, keeps staff edits (npx prisma db seed)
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
