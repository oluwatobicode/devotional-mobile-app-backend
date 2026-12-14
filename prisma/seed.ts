/**
 * Seeds the rows the API needs to run. Safe to run again: existing rows are
 * left as they are (an admin may have changed them).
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

async function seedAppStatus(prisma: PrismaClient): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key: APP_STATUS_SETTING_KEY },
    create: { key: APP_STATUS_SETTING_KEY, value: { ...FALLBACK_APP_STATUS } },
    update: {},
  });
}

/**
 * The app's reading plans (lamb-app/src/data/reading-plans.json: id, title, days), so
 * PlanProgress rows pushed by sync have a plan to point at. Copy the file again when
 * the app adds a plan.
 */
async function seedReadingPlans(prisma: PrismaClient): Promise<void> {
  const plans = JSON.parse(
    readFileSync(join(__dirname, 'data/reading-plans.json'), 'utf8'),
  ) as { id: string; title: string; days: object[] }[];
  for (const plan of plans) {
    await prisma.readingPlan.upsert({
      where: { id: plan.id },
      create: plan,
      update: {},
    });
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
  try {
    await seedAppStatus(prisma);
    await seedReadingPlans(prisma);
    console.log('Seed done.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
