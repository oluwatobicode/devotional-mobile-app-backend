// one word-of-the-day job run at 02:05 Lagos time today; prints the result and timing
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dist = (p) => require(`../dist/${p}`);
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { PrismaModule } = dist('prisma/prisma.module');
const { RedisModule } = dist('redis/redis.module');
const { WordMorningModule } = dist(
  'modules/word-of-the-day/word-of-the-day.module',
);
const { WordMorningService } = dist(
  'modules/word-of-the-day/word-morning.service',
);

if (!process.env.DATABASE_URL.includes('/lamba_load'))
  throw new Error('refusing: not the load db');

class WotdLoadModule {}
Module({ imports: [PrismaModule, RedisModule, WordMorningModule] })(
  WotdLoadModule,
);

const app = await NestFactory.createApplicationContext(WotdLoadModule, {
  logger: ['error', 'warn', 'log'],
});
const service = app.get(WordMorningService);
// 01:05 UTC is 02:05 in Lagos (UTC+1, no DST)
const now = new Date(
  `${process.env.WOTD_DAY ?? new Date().toISOString().slice(0, 10)}T01:05:00Z`,
);
const t0 = Date.now();
const result = await service.run(now);
const ms = Date.now() - t0;
console.log(
  JSON.stringify({
    now,
    ms,
    perUserMs: result.users ? +(ms / result.users).toFixed(2) : null,
    ...result,
  }),
);
await app.close();
