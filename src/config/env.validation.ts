import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

loadDotenv({ quiet: true });

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const base64Key32 = z
  .string()
  .refine(
    (v) => Buffer.from(v, 'base64').length === 32,
    'must be 32 bytes, base64 encoded (openssl rand -base64 32)',
  );

export const DEFAULT_MAIL_FROM = 'Lamba <hello@lamba.app>';
const MAIL_FROM_PATTERN =
  /^(?:[^<>]*<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;

const commaList = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const SOCIAL_SIGN_IN_KEYS = [
  'GOOGLE_CLIENT_IDS',
  'APPLE_BUNDLE_ID',
  'APPLE_TEAM_ID',
  'APPLE_KEY_ID',
  'APPLE_PRIVATE_KEY',
] as const;

export const envSchema = z
  .object({
    // Required: a missing NODE_ENV must never mean development in production
    NODE_ENV: z.enum(['development', 'test', 'production'], {
      error: 'must be development, test or production',
    }),
    PORT: z.coerce.number().int().positive().default(3000),
    // Interface to listen on; defaults to loopback in production (see listenHost)
    HOST: optional(z.string().min(1)),

    // Prisma pool size per process (API 15, worker 8 by default)
    DATABASE_POOL_MAX: optional(z.coerce.number().int().min(1).max(100)),
    WORKER_DATABASE_POOL_MAX: optional(z.coerce.number().int().min(1).max(100)),
    // How long a query waits for a pool connection (or a new one to open) before 503
    DATABASE_CONNECT_TIMEOUT_MS: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce.number().int().min(100).max(60_000).default(10_000),
    ),

    DATABASE_URL: z.url(),
    REDIS_URL: z.url(),

    // Required: signs access tokens / wraps every user's data key.
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    ENCRYPTION_MASTER_KEY: base64Key32,

    //  (auth)
    RESEND_API_KEY: optional(z.string()),
    MAIL_FROM: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z
        .string()
        .regex(MAIL_FROM_PATTERN, 'must look like "Lamba <hello@lamba.app>"')
        .default(DEFAULT_MAIL_FROM),
    ),
    GOOGLE_CLIENT_IDS: optional(commaList),
    APPLE_BUNDLE_ID: optional(z.string()),
    APPLE_TEAM_ID: optional(z.string()),
    APPLE_KEY_ID: optional(z.string()),

    APPLE_PRIVATE_KEY: optional(
      z
        .string()
        .refine(
          (v) => v.includes('-----BEGIN PRIVATE KEY-----'),
          'must be the .p8 key, including "-----BEGIN PRIVATE KEY-----"',
        ),
    ),

    // (sermons)
    YOUTUBE_API_KEY: optional(z.string()),
    YOUTUBE_PLAYLIST_ID: optional(z.string()),

    // Phase 4 / 6 (BIBLE)
    YOUVERSION_APP_KEY: optional(z.string()),
    EXPO_ACCESS_TOKEN: optional(z.string()),

    APP_DEEP_LINK: z.string().default('lambapp://'),
    // https page that opens the app from email links (block 2.2). Optional.
    APP_WEB_URL: optional(z.url()),
    SENTRY_DSN: optional(z.url()),
  })
  .superRefine((env, ctx) => {
    // Without it emails are only logged: no verify or reset links reach users.
    if (env.NODE_ENV === 'production' && !env.RESEND_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['RESEND_API_KEY'],
        message: 'is required in production',
      });
    }
    // google/apple keys required in production (apple revoke on delete)
    if (env.NODE_ENV === 'production') {
      for (const key of SOCIAL_SIGN_IN_KEYS) {
        const value = env[key];
        if (!value || (Array.isArray(value) && value.length === 0)) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'is required in production',
          });
        }
      }
    }
    // Without it the sermon sync silently skips and /v1/sermons has no playlistId.
    if (env.NODE_ENV === 'production' && !env.YOUTUBE_PLAYLIST_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['YOUTUBE_PLAYLIST_ID'],
        message: 'is required in production',
      });
    }
    if (env.NODE_ENV === 'production') {
      for (const issue of productionSecretIssues(env)) ctx.addIssue(issue);
    }
  });

// The fake secrets in .github/workflows/ci.yml: public, so never valid in production
export const CI_JWT_SECRET = 'ci-only-fake-jwt-secret-not-a-real-secret-0000';
export const CI_ENCRYPTION_MASTER_KEY =
  'Y2ktb25seS1mYWtlLW1hc3Rlci1rZXktMzJieXRlcyE=';
// The dev Postgres password in docker-compose.yml and .env.example
export const DEV_POSTGRES_PASSWORD = 'lamba';

type SecretIssue = { code: 'custom'; path: string[]; message: string };

// production refuses known public secrets, the dev db password and a Redis without one
export function productionSecretIssues(env: {
  JWT_SECRET: string;
  ENCRYPTION_MASTER_KEY: string;
  DATABASE_URL: string;
  REDIS_URL: string;
}): SecretIssue[] {
  const issues: SecretIssue[] = [];
  const add = (key: string, message: string) =>
    issues.push({ code: 'custom', path: [key], message });
  if (env.JWT_SECRET === CI_JWT_SECRET || /ci-only/i.test(env.JWT_SECRET)) {
    add('JWT_SECRET', 'is the public CI value; generate a fresh one');
  }
  const masterKeyText = Buffer.from(
    env.ENCRYPTION_MASTER_KEY,
    'base64',
  ).toString('latin1');
  if (
    env.ENCRYPTION_MASTER_KEY === CI_ENCRYPTION_MASTER_KEY ||
    /ci-only/i.test(masterKeyText)
  ) {
    add(
      'ENCRYPTION_MASTER_KEY',
      'is the public CI value; generate a fresh one',
    );
  }
  const db = safeUrl(env.DATABASE_URL);
  if (db && decodeURIComponent(db.password) === DEV_POSTGRES_PASSWORD) {
    add('DATABASE_URL', 'uses the dev password "lamba"; set a strong one');
  }
  const redis = safeUrl(env.REDIS_URL);
  if (redis && !redis.password) {
    add('REDIS_URL', 'has no password; use redis://:<password>@host:6379');
  }
  return issues;
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(
      `Invalid environment variables:\n${lines.join('\n')}\n` +
        'Copy .env.example to .env and fill in the missing values.',
    );
  }
  return result.data;
}

// Validated once at startup.
export const env: Env = validateEnv(process.env);

export const isProduction = env.NODE_ENV === 'production';

// API listen address: HOST, else loopback in production (nginx in front), else every interface
export function listenHost(config: Pick<Env, 'HOST' | 'NODE_ENV'>): string {
  if (config.HOST) return config.HOST;
  return config.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0';
}

// True for 127.0.0.0/8, ::1 and localhost
export function isLoopbackHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

// Default pool sizes; DATABASE_POOL_MAX / WORKER_DATABASE_POOL_MAX override them
export const DEFAULT_DATABASE_POOL_MAX = { api: 15, worker: 8 } as const;

export type ProcessRole = keyof typeof DEFAULT_DATABASE_POOL_MAX;

// pool size for this process role
export function databasePoolMax(
  config: Pick<Env, 'DATABASE_POOL_MAX' | 'WORKER_DATABASE_POOL_MAX'>,
  role: ProcessRole,
): number {
  const override =
    role === 'worker'
      ? config.WORKER_DATABASE_POOL_MAX
      : config.DATABASE_POOL_MAX;
  return override ?? DEFAULT_DATABASE_POOL_MAX[role];
}
