// makes one redis session + 15-min access token per user; writes load/.out/tokens.json
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const dist = (p) => require(`../dist/${p}`);
const { PrismaClient } = dist('generated/prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { RedisService } = dist('redis/redis.service');
const { SessionService } = dist('modules/auth/session.service');
const { AccessTokenService } = dist('modules/auth/access-token.service');

if (
  !process.env.DATABASE_URL.includes('/lamba_load') ||
  !process.env.REDIS_URL.endsWith('/11')
) {
  throw new Error('refusing: not the load db / redis db 11');
}

// devices per user: extra sessions for the hot-spot scenario
const DEVICES = Number(process.env.DEVICES ?? 1);
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
const redis = new RedisService();
const sessions = new SessionService(redis);
const tokens = new AccessTokenService();

const users = await prisma.user.findMany({
  select: { id: true, email: true },
  orderBy: { email: 'asc' },
});
const out = [];
for (const u of users) {
  const devices = [];
  for (let d = 0; d < DEVICES; d++) {
    const { sessionId } = await sessions.create(u.id, { platform: 'ios' });
    const { accessToken } = await tokens.sign({ userId: u.id, sessionId });
    devices.push(accessToken);
  }
  out.push({ id: u.id, email: u.email, tokens: devices });
}
mkdirSync(new URL('./.out/', import.meta.url), { recursive: true });
writeFileSync(
  new URL('./.out/tokens.json', import.meta.url),
  JSON.stringify(out),
);
console.log(`tokens: ${out.length} users x ${DEVICES} devices`);
await prisma.$disconnect();
await redis.client.quit();
