// runs a command with the load-test env built from .env; prints no secrets
import { spawn } from 'node:child_process';
import { config } from 'dotenv';

const parsed = config({ quiet: true }).parsed ?? {};
const db = new URL(parsed.DATABASE_URL);
db.pathname = `/${process.env.LOAD_DB_NAME ?? 'lamba_load'}`;
const redis = new URL(parsed.REDIS_URL);
redis.pathname = `/${process.env.LOAD_REDIS_DB ?? '11'}`;

const env = {
  ...process.env,
  ...parsed,
  NODE_ENV: 'production',
  PORT: process.env.LOAD_PORT ?? '3100',
  DATABASE_URL: db.toString(),
  REDIS_URL: redis.toString(),
  // admin url: same server, the maintenance db, for create/drop
  LOAD_ADMIN_DATABASE_URL: Object.assign(new URL(db), {
    pathname: '/postgres',
  }).toString(),
  // no real mail, push, youtube or bible calls from the load stack
  RESEND_API_KEY: 're_loadtest_not_a_key',
  EXPO_ACCESS_TOKEN: '',
  YOUTUBE_API_KEY: '',
  YOUVERSION_APP_KEY: '',
  SENTRY_DSN: '',
  // production needs apple values; dummies, apple is never called here
  APPLE_TEAM_ID: parsed.APPLE_TEAM_ID || 'LOADTEST00',
  APPLE_KEY_ID: parsed.APPLE_KEY_ID || 'LOADTEST00',
  APPLE_PRIVATE_KEY:
    parsed.APPLE_PRIVATE_KEY ||
    '-----BEGIN PRIVATE KEY-----\nbG9hZHRlc3Q=\n-----END PRIVATE KEY-----',
};

const [cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, { env, stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
