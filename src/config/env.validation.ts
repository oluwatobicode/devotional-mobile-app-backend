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
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: z.coerce.number().int().positive().default(3000),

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
    // Google / Apple sign-in (block 2.5). Optional in development and tests
    // (the endpoints answer 503 SIGN_IN_METHOD_UNAVAILABLE); production needs
    // them all, including the Apple key, which revokes Sign in with Apple when
    // an account is deleted (Apple requires it).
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
  });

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

/** Validated once at startup. */
export const env: Env = validateEnv(process.env);

export const isProduction = env.NODE_ENV === 'production';
