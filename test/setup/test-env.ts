import { config as loadDotenv } from 'dotenv';
import { resolve } from 'node:path';

/**
 * Where the e2e tests run. They delete rows and flush Redis, so they must
 * never point at the dev database:
 *
 * - `TEST_DATABASE_URL` / `TEST_REDIS_URL` win when set;
 * - otherwise the database is `DATABASE_URL`'s with `_test` appended
 *   (`lamba` → `lamba_test`; a name already ending in `_test` is kept), and
 *   Redis is `REDIS_URL`'s server, db 15;
 * - anything whose database name doesn't end in `_test` is refused.
 */
export const TEST_REDIS_DB = 15;

export interface TestEnv {
  databaseUrl: string;
  databaseName: string;
  redisUrl: string;
}

export function resolveTestEnv(): TestEnv {
  loadDotenv({ path: resolve(__dirname, '../../.env'), quiet: true });

  const databaseUrl =
    process.env.TEST_DATABASE_URL ||
    deriveDatabaseUrl(required('DATABASE_URL'));
  const databaseName = databaseNameOf(databaseUrl);
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to run the e2e tests against database "${databaseName}": ` +
        'they delete data. Use a database whose name ends in "_test" ' +
        '(set TEST_DATABASE_URL, or leave it unset to use DATABASE_URL + "_test").',
    );
  }

  const redisUrl =
    process.env.TEST_REDIS_URL || deriveRedisUrl(required('REDIS_URL'));
  return { databaseUrl, databaseName, redisUrl };
}

/** Points this process (and the app modules it loads later) at the test stores. */
export function applyTestEnv(env: TestEnv): void {
  process.env.TEST_DATABASE_URL = env.databaseUrl;
  process.env.TEST_REDIS_URL = env.redisUrl;
  process.env.DATABASE_URL = env.databaseUrl;
  process.env.REDIS_URL = env.redisUrl;
  process.env.NODE_ENV = 'test';
}

export function deriveDatabaseUrl(url: string): string {
  const parsed = new URL(url);
  const name = databaseNameOf(url);
  if (!name.endsWith('_test')) parsed.pathname = `/${name}_test`;
  return parsed.toString();
}

export function deriveRedisUrl(url: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${TEST_REDIS_DB}`;
  return parsed.toString();
}

export function databaseNameOf(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!name) throw new Error(`No database name in ${redact(url)}`);
  return name;
}

/** The URL without its password, for error messages. */
export function redact(url: string): string {
  const parsed = new URL(url);
  if (parsed.password) parsed.password = '***';
  return parsed.toString();
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set: the e2e tests derive their test database and Redis from it ` +
        '(or set TEST_DATABASE_URL and TEST_REDIS_URL).',
    );
  }
  return value;
}
