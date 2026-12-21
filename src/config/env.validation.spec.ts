import {
  CI_ENCRYPTION_MASTER_KEY,
  CI_JWT_SECRET,
  databasePoolMax,
  isLoopbackHost,
  listenHost,
  validateEnv,
} from './env.validation';

const minimal = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://lamba:lamba@localhost:5432/lamba',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
  ENCRYPTION_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
};

// production refuses the dev db password and a Redis without one (block 6.4)
const prodStores = {
  DATABASE_URL: 'postgresql://lamba:Strong-pw-9f2@localhost:5432/lamba',
  REDIS_URL: 'redis://:Strong-redis-pw@localhost:6379',
};

// Google / Apple sign-in settings production needs (fake values).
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
    expect(env.HOST).toBeUndefined();
    expect(env.DATABASE_CONNECT_TIMEOUT_MS).toBe(10_000);
  });

  // block 6.4 (M3): a missing NODE_ENV no longer silently means development
  it('requires NODE_ENV and refuses unknown values', () => {
    const { NODE_ENV: _omit, ...withoutNodeEnv } = minimal;
    void _omit;
    expect(() => validateEnv(withoutNodeEnv)).toThrow(/NODE_ENV/);
    expect(() => validateEnv({ ...minimal, NODE_ENV: '' })).toThrow(/NODE_ENV/);
    expect(() => validateEnv({ ...minimal, NODE_ENV: 'prod' })).toThrow(
      /NODE_ENV: must be development, test or production/,
    );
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
        ...prodStores,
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
      ...prodStores,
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
      ...prodStores,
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

  describe('production secrets (block 6.4: H2, M3)', () => {
    const prod = {
      ...minimal,
      ...prodStores,
      ...socialSignIn,
      NODE_ENV: 'production',
      YOUTUBE_PLAYLIST_ID: 'PLx',
      RESEND_API_KEY: 're_x',
    };
    const messageOf = (raw: Record<string, string>) => {
      try {
        validateEnv(raw);
        return '';
      } catch (err) {
        return (err as Error).message;
      }
    };

    it('accepts real-looking values', () => {
      expect(validateEnv(prod).NODE_ENV).toBe('production');
    });

    it('refuses the CI JWT secret and master key', () => {
      expect(messageOf({ ...prod, JWT_SECRET: CI_JWT_SECRET })).toMatch(
        /JWT_SECRET: is the public CI value/,
      );
      expect(
        messageOf({
          ...prod,
          JWT_SECRET: 'CI-ONLY-another-fake-secret-000000',
        }),
      ).toMatch(/JWT_SECRET/);
      expect(
        messageOf({ ...prod, ENCRYPTION_MASTER_KEY: CI_ENCRYPTION_MASTER_KEY }),
      ).toMatch(/ENCRYPTION_MASTER_KEY: is the public CI value/);
      const otherCiKey = Buffer.from(
        'ci-only-other-fake-master-key-32',
      ).toString('base64');
      expect(messageOf({ ...prod, ENCRYPTION_MASTER_KEY: otherCiKey })).toMatch(
        /ENCRYPTION_MASTER_KEY/,
      );
    });

    it('refuses the dev Postgres password and a Redis URL without a password', () => {
      expect(
        messageOf({
          ...prod,
          DATABASE_URL: 'postgresql://lamba:lamba@localhost:5432/lamba',
        }),
      ).toMatch(/DATABASE_URL: uses the dev password/);
      expect(
        messageOf({ ...prod, REDIS_URL: 'redis://localhost:6379' }),
      ).toMatch(/REDIS_URL: has no password/);
      expect(
        validateEnv({ ...prod, REDIS_URL: 'redis://app:pw@localhost:6379/0' })
          .REDIS_URL,
      ).toBe('redis://app:pw@localhost:6379/0');
    });

    it('lets development and tests keep the dev values', () => {
      for (const NODE_ENV of ['development', 'test']) {
        expect(() =>
          validateEnv({
            ...minimal,
            NODE_ENV,
            JWT_SECRET: CI_JWT_SECRET,
            ENCRYPTION_MASTER_KEY: CI_ENCRYPTION_MASTER_KEY,
          }),
        ).not.toThrow();
      }
    });
  });

  describe('listen host (block 6.4: H1)', () => {
    it('defaults to loopback in production and every interface elsewhere', () => {
      expect(listenHost({ NODE_ENV: 'production', HOST: undefined })).toBe(
        '127.0.0.1',
      );
      expect(listenHost({ NODE_ENV: 'development', HOST: undefined })).toBe(
        '0.0.0.0',
      );
      expect(listenHost({ NODE_ENV: 'test', HOST: undefined })).toBe('0.0.0.0');
    });

    it('HOST wins, and empty means unset', () => {
      expect(listenHost({ NODE_ENV: 'production', HOST: '10.0.0.5' })).toBe(
        '10.0.0.5',
      );
      expect(validateEnv({ ...minimal, HOST: '' }).HOST).toBeUndefined();
      expect(validateEnv({ ...minimal, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
    });

    it('knows loopback addresses', () => {
      for (const host of ['127.0.0.1', '127.1.2.3', '::1', 'localhost']) {
        expect(isLoopbackHost(host)).toBe(true);
      }
      for (const host of ['0.0.0.0', '::', '10.0.0.1', '128.0.0.1']) {
        expect(isLoopbackHost(host)).toBe(false);
      }
    });
  });

  describe('database pool (block 6.4)', () => {
    it('defaults to 15 for the API and 8 for the worker', () => {
      const env = validateEnv(minimal);
      expect(databasePoolMax(env, 'api')).toBe(15);
      expect(databasePoolMax(env, 'worker')).toBe(8);
    });

    it('takes overrides per process and checks them', () => {
      const env = validateEnv({
        ...minimal,
        DATABASE_POOL_MAX: '20',
        WORKER_DATABASE_POOL_MAX: '4',
        DATABASE_CONNECT_TIMEOUT_MS: '2500',
      });
      expect(databasePoolMax(env, 'api')).toBe(20);
      expect(databasePoolMax(env, 'worker')).toBe(4);
      expect(env.DATABASE_CONNECT_TIMEOUT_MS).toBe(2500);
      expect(() => validateEnv({ ...minimal, DATABASE_POOL_MAX: '0' })).toThrow(
        /DATABASE_POOL_MAX/,
      );
      expect(() =>
        validateEnv({ ...minimal, DATABASE_POOL_MAX: 'many' }),
      ).toThrow(/DATABASE_POOL_MAX/);
    });
  });
});
