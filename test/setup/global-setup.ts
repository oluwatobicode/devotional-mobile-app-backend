import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { applyTestEnv, redact, resolveTestEnv, type TestEnv } from './test-env';

/**
 * Jest e2e globalSetup: picks the test database and Redis (see test-env.ts),
 * creates the database if it is missing, and applies the migrations once.
 */
export default async function globalSetup(): Promise<void> {
  const env = resolveTestEnv();
  applyTestEnv(env);
  await ensureDatabase(env);

  try {
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: resolve(__dirname, '../..'),
      env: { ...process.env, DATABASE_URL: env.databaseUrl },
      stdio: 'pipe',
    });
  } catch (err) {
    const out = err as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(
      `prisma migrate deploy failed on ${redact(env.databaseUrl)}:\n` +
        `${out.stdout?.toString() ?? ''}${out.stderr?.toString() ?? ''}`,
    );
  }
}

/** Creates the test database through the server's `postgres` database. */
async function ensureDatabase(env: TestEnv): Promise<void> {
  const adminUrl = new URL(env.databaseUrl);
  adminUrl.pathname = '/postgres';
  adminUrl.search = '';
  const createdb = `createdb -h ${adminUrl.hostname} -p ${adminUrl.port || 5432} -U ${decodeURIComponent(adminUrl.username)} ${env.databaseName}`;

  if (!/^\w+$/.test(env.databaseName)) {
    throw new Error(
      `Test database name "${env.databaseName}" has unusual characters; create it yourself: ${createdb}`,
    );
  }

  const client = new Client({ connectionString: adminUrl.toString() });
  try {
    await client.connect();
    const { rowCount } = await client.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [env.databaseName],
    );
    if (!rowCount) {
      await client.query(`CREATE DATABASE "${env.databaseName}"`);
    }
  } catch (err) {
    throw new Error(
      `Could not check or create the test database "${env.databaseName}" ` +
        `(${(err as Error).message}). Is Postgres running (docker compose up -d)? ` +
        `Or create it yourself: ${createdb}`,
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}
