// seeds the load db: users, sermons, verses, circles, push tokens; run via with-env.mjs
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const dist = (p) => require(`../dist/${p}`);
const { PrismaClient } = dist('generated/prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { CryptoService } = dist('common/crypto/crypto.service');
const { newUserData } = dist('modules/auth/new-user');
const { hashPassword } = dist('common/utils/password');
const { THEME_IDS } = dist('types/themes');
const { CHAPTERS_BY_BOOK } = dist('modules/sync/bible-books');

const USERS = Number(process.env.USERS ?? 2000);
const VERSES = Number(process.env.VERSES ?? 3000);
const SERMONS = 60;
const CIRCLE_SIZE = 5;
export const PASSWORD = 'load test passphrase 42';

if (!process.env.DATABASE_URL.includes('/lamba_load')) {
  throw new Error('refusing to seed: DATABASE_URL is not the lamba_load db');
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
// only createUserKey is used; it needs the keyring, not prisma
const crypto = new CryptoService(prisma);

// runs fn over items with a fixed number in flight
async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

const pick = (arr, n) => arr[n % arr.length];
const ZONES = [
  'Africa/Lagos',
  'Africa/Lagos',
  'Africa/Lagos',
  'Africa/Lagos',
  'Africa/Lagos',
  'Africa/Lagos',
  'Africa/Lagos',
  'Africa/Lagos',
  'Europe/London',
  'America/New_York',
];

async function users() {
  const existing = await prisma.user.count();
  if (existing >= USERS) return console.log(`users: ${existing} already`);
  const hash = await hashPassword(PASSWORD);
  const todo = Array.from({ length: USERS - existing }, (_, k) => existing + k);
  const t0 = Date.now();
  await pool(todo, 16, async (i) => {
    const data = newUserData(crypto, {
      email: `load-${i}@example.invalid`,
      name: `Load User ${i}`,
      passwordHash: hash,
      timezone: pick(ZONES, i),
    });
    await prisma.user.create({ data });
  });
  console.log(`users: ${todo.length} created in ${Date.now() - t0} ms`);
}

async function sermons() {
  const now = Date.now();
  const rows = Array.from({ length: SERMONS }, (_, i) => ({
    id: `loadSermon${String(i).padStart(3, '0')}`,
    rawTitle: `Load sermon ${i}`,
    title: `Load sermon ${i}`,
    durationSec: 1800 + i * 30,
    publishedAt: new Date(now - i * 7 * 86400_000),
  }));
  const r = await prisma.sermon.createMany({
    data: rows,
    skipDuplicates: true,
  });
  console.log(`sermons: ${r.count}`);
}

async function verses() {
  const books = Object.keys(CHAPTERS_BY_BOOK);
  const rows = [];
  const seen = new Set();
  for (let i = 0; rows.length < VERSES; i++) {
    const book = pick(books, i);
    const round = Math.floor(i / books.length);
    const chapter = 1 + ((round * 7) % CHAPTERS_BY_BOOK[book]);
    const verse = 1 + (round % 30);
    if (seen.has(`${book}.${chapter}.${verse}`)) continue;
    seen.add(`${book}.${chapter}.${verse}`);
    rows.push({
      id: `${book}.${chapter}.${verse}`,
      book,
      chapter,
      verse,
      text: `Placeholder verse text ${i} for the load test, about the length of a real verse in the KJV.`,
      thought: `Placeholder thought ${i}: a short reflection a person would write.`,
      themes: [pick(THEME_IDS, i), pick(THEME_IDS, i * 3 + 1)],
      seasons: i % 40 === 0 ? ['advent'] : [],
      status: 'APPROVED',
      reviewedBy: 'load-test',
      reviewedAt: new Date(),
    });
  }
  const r = await prisma.verse.createMany({ data: rows, skipDuplicates: true });
  console.log(
    `verses: ${r.count} new (${await prisma.verse.count({ where: { status: 'APPROVED' } })} approved)`,
  );
}

// groups of 5 for the first 80% of users; one push token for half of them
async function circlesAndTokens() {
  if ((await prisma.circle.count()) > 0) return console.log('circles: already');
  const ids = (
    await prisma.user.findMany({
      select: { id: true },
      orderBy: { email: 'asc' },
    })
  ).map((u) => u.id);
  const grouped = ids.slice(0, Math.floor(ids.length * 0.8));
  const groups = [];
  for (let i = 0; i + CIRCLE_SIZE <= grouped.length; i += CIRCLE_SIZE)
    groups.push(grouped.slice(i, i + CIRCLE_SIZE));
  const challenge = await prisma.challenge.findFirst({ select: { id: true } });
  await pool(groups, 8, async (members) => {
    await prisma.circle.create({
      data: {
        name: 'Load circle',
        type: 'GROUP',
        maxMembers: 12,
        challengeId: challenge?.id ?? null,
        challengeStartOn: challenge
          ? new Date(Date.now() - 10 * 86400_000)
          : null,
        members: {
          create: members.map((userId, k) => ({
            userId,
            role: 'DOER',
            badge: k === 0 ? 'OWNER' : null,
          })),
        },
      },
    });
  });
  const tokenRows = ids
    .filter((_, i) => i % 2 === 0)
    .map((userId) => ({
      userId,
      token: `ExponentPushToken[load-${randomUUID()}]`,
      platform: 'IOS',
    }));
  await prisma.pushToken.createMany({ data: tokenRows });
  console.log(`circles: ${groups.length}, push tokens: ${tokenRows.length}`);
}

await users();
await sermons();
await verses();
await circlesAndTokens();
await prisma.$disconnect();
