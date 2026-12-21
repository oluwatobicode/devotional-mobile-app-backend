// writes load/.out/cursors.json (each user's latest rev) and cursors-back20.json
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const TABLES = [
  'DayTrack',
  'GraceDay',
  'ChapterRead',
  'BiblePosition',
  'Highlight',
  'Bookmark',
  'SermonProgress',
  'PlanProgress',
  'MilestoneSeen',
  'InboxItem',
  'Preferences',
  'PrayerPoint',
  'PrayerSession',
  'SermonNote',
];

if (!process.env.DATABASE_URL.includes('/lamba_load'))
  throw new Error('refusing: not the load db');
const db = new Client({
  connectionString: process.env.DATABASE_URL.replace(/\?.*$/, ''),
});
await db.connect();
const union = TABLES.map((t) => `SELECT "userId", rev FROM "${t}"`).join(
  ' UNION ALL ',
);
// rev: latest; back20: 20 rows back, so an incremental pull returns ~20 changes
const { rows } = await db.query(`
  SELECT "userId", max(rev)::text AS rev, min(rev) FILTER (WHERE rn <= 20)::text AS back20
  FROM (SELECT "userId", rev, row_number() OVER (PARTITION BY "userId" ORDER BY rev DESC) AS rn FROM (${union}) u) x
  WHERE rn <= 20 GROUP BY "userId"`);
const out = Object.fromEntries(rows.map((r) => [r.userId, r.rev]));
writeFileSync(
  new URL('./.out/cursors-back20.json', import.meta.url),
  JSON.stringify(
    Object.fromEntries(
      rows.map((r) => [r.userId, String(BigInt(r.back20) - 1n)]),
    ),
  ),
);
writeFileSync(
  new URL('./.out/cursors.json', import.meta.url),
  JSON.stringify(out),
);
console.log(`cursors: ${rows.length} users`);
await db.end();
