import { validateEnv } from './env.validation';

const minimal = {
  DATABASE_URL: 'postgresql://lamba:lamba@localhost:5432/lamba',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
  ENCRYPTION_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
};

/** Google / Apple sign-in settings production needs (fake values). */
const socialSignIn = {
  GOOGLE_CLIENT_IDS: 'ios.apps.googleusercontent.com',
  APPLE_BUNDLE_ID: 'com.treasure.lamba',
  APPLE_TEAM_ID: 'TEAM123456',
  APPLE_KEY_ID: 'KEY1234567',
  APPLE_PRIVATE_KEY:
    '-----BEGIN PRIVATE KEY-----\\nMIGTAgEA\\n-----END PRIVATE KEY-----',
};

describe('validateEnv', () => {
  it('accepts the minimal set and fills defaults', () => {
    const env = validateEnv(minimal);
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.APP_DEEP_LINK).toBe('lambapp://');
  });

  it('treats empty values as missing', () => {
    const env = validateEnv({
      ...minimal,
      SENTRY_DSN: '',
      YOUTUBE_API_KEY: '',
    });
    expect(env.SENTRY_DSN).toBeUndefined();
    expect(env.YOUTUBE_API_KEY).toBeUndefined();
  });

  it('requires JWT_SECRET and ENCRYPTION_MASTER_KEY', () => {
    const { DATABASE_URL, REDIS_URL } = minimal;
    expect(() => validateEnv({ DATABASE_URL, REDIS_URL })).toThrow(
      /JWT_SECRET[\s\S]*ENCRYPTION_MASTER_KEY/,
    );
    expect(() =>
      validateEnv({ ...minimal, JWT_SECRET: '', ENCRYPTION_MASTER_KEY: '' }),
    ).toThrow(/JWT_SECRET[\s\S]*ENCRYPTION_MASTER_KEY/);
    expect(() => validateEnv({ ...minimal, JWT_SECRET: 'short' })).toThrow(
      /JWT_SECRET: must be at least 32 characters/,
    );
  });

  it('lists every missing required variable', () => {
    expect(() => validateEnv({})).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
  });

  it('rejects a master key that is not 32 bytes', () => {
    expect(() =>
      validateEnv({ ...minimal, ENCRYPTION_MASTER_KEY: 'c2hvcnQ=' }),
    ).toThrow(/ENCRYPTION_MASTER_KEY/);
    const key = Buffer.alloc(32, 1).toString('base64');
    expect(
      validateEnv({ ...minimal, ENCRYPTION_MASTER_KEY: key })
        .ENCRYPTION_MASTER_KEY,
    ).toBe(key);
  });

  it('splits Google client ids', () => {
    const env = validateEnv({ ...minimal, GOOGLE_CLIENT_IDS: 'a, b ,,c' });
    expect(env.GOOGLE_CLIENT_IDS).toEqual(['a', 'b', 'c']);
  });

  it('requires YOUTUBE_PLAYLIST_ID in production only', () => {
    expect(() => validateEnv({ ...minimal, NODE_ENV: 'production' })).toThrow(
      /YOUTUBE_PLAYLIST_ID: is required in production/,
    );
    expect(() =>
      validateEnv({
        ...minimal,
        NODE_ENV: 'production',
        YOUTUBE_PLAYLIST_ID: '',
      }),
    ).toThrow(/YOUTUBE_PLAYLIST_ID/);
    expect(
      validateEnv({
        ...minimal,
        NODE_ENV: 'production',
        YOUTUBE_PLAYLIST_ID: 'PLx',
        RESEND_API_KEY: 're_test',
        ...socialSignIn,
      }).YOUTUBE_PLAYLIST_ID,
    ).toBe('PLx');
    expect(
      validateEnv({ ...minimal, NODE_ENV: 'development' }).YOUTUBE_PLAYLIST_ID,
    ).toBeUndefined();
  });

  it('requires RESEND_API_KEY in production only', () => {
    const prod = {
      ...minimal,
      NODE_ENV: 'production',
      YOUTUBE_PLAYLIST_ID: 'PLx',
      ...socialSignIn,
    };
    expect(() => validateEnv(prod)).toThrow(
      /RESEND_API_KEY: is required in production/,
    );
    expect(() => validateEnv({ ...prod, RESEND_API_KEY: '' })).toThrow(
      /RESEND_API_KEY/,
    );
    expect(
      validateEnv({ ...prod, RESEND_API_KEY: 're_x' }).RESEND_API_KEY,
    ).toBe('re_x');
    expect(validateEnv({ ...minimal, NODE_ENV: 'test' }).RESEND_API_KEY).toBe(
      undefined,
    );
  });

  it('defaults MAIL_FROM and checks its format', () => {
    expect(validateEnv(minimal).MAIL_FROM).toBe('Lamba <hello@lamba.app>');
    expect(validateEnv({ ...minimal, MAIL_FROM: '' }).MAIL_FROM).toBe(
      'Lamba <hello@lamba.app>',
    );
    expect(
      validateEnv({ ...minimal, MAIL_FROM: 'Lamb <lamb@example.com>' })
        .MAIL_FROM,
    ).toBe('Lamb <lamb@example.com>');
    expect(
      validateEnv({ ...minimal, MAIL_FROM: 'hello@lamba.app' }).MAIL_FROM,
    ).toBe('hello@lamba.app');
    expect(() => validateEnv({ ...minimal, MAIL_FROM: 'Lamba' })).toThrow(
      /MAIL_FROM/,
    );
  });

  it('APP_WEB_URL is optional and must be a URL', () => {
    expect(validateEnv(minimal).APP_WEB_URL).toBeUndefined();
    expect(validateEnv({ ...minimal, APP_WEB_URL: '' }).APP_WEB_URL).toBe(
      undefined,
    );
    expect(
      validateEnv({ ...minimal, APP_WEB_URL: 'https://lamba.app' }).APP_WEB_URL,
    ).toBe('https://lamba.app');
    expect(() => validateEnv({ ...minimal, APP_WEB_URL: 'not a url' })).toThrow(
      /APP_WEB_URL/,
    );
  });

  it('requires Google and Apple sign-in settings in production only', () => {
    const prod = {
      ...minimal,
      NODE_ENV: 'production',
      YOUTUBE_PLAYLIST_ID: 'PLx',
      RESEND_API_KEY: 're_x',
    };
    let message = '';
    try {
      validateEnv(prod);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const key of Object.keys(socialSignIn)) {
      expect(message).toContain(`${key}: is required in production`);
    }
    expect(() =>
      validateEnv({ ...prod, ...socialSignIn, GOOGLE_CLIENT_IDS: ' , ' }),
    ).toThrow(/GOOGLE_CLIENT_IDS: is required in production/);
    expect(() =>
      validateEnv({ ...prod, ...socialSignIn, APPLE_KEY_ID: '' }),
    ).toThrow(/APPLE_KEY_ID: is required in production/);

    const env = validateEnv({ ...prod, ...socialSignIn });
    expect(env.APPLE_BUNDLE_ID).toBe('com.treasure.lamba');
    // Development and tests run without them (the endpoints answer 503).
    const dev = validateEnv({ ...minimal, NODE_ENV: 'test' });
    expect(dev.GOOGLE_CLIENT_IDS).toBeUndefined();
    expect(dev.APPLE_PRIVATE_KEY).toBeUndefined();
  });

  it('checks APPLE_PRIVATE_KEY looks like a .p8 key', () => {
    expect(() =>
      validateEnv({ ...minimal, APPLE_PRIVATE_KEY: 'not-a-key' }),
    ).toThrow(/APPLE_PRIVATE_KEY: must be the \.p8 key/);
  });
});
