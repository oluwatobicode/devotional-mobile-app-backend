import { deriveDatabaseUrl, deriveRedisUrl, resolveTestEnv } from './test-env';

describe('e2e test environment (test/setup)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('this run points at a "_test" database and Redis db 15 (or the TEST_ ones)', () => {
    expect(new URL(process.env.DATABASE_URL!).pathname).toMatch(/_test$/);
    expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
    expect(process.env.REDIS_URL).toBe(process.env.TEST_REDIS_URL);
  });

  it('derives the test database by appending _test, keeping one that has it', () => {
    expect(
      deriveDatabaseUrl(
        'postgresql://lamba:lamba@localhost:5432/lamba?schema=public',
      ),
    ).toBe('postgresql://lamba:lamba@localhost:5432/lamba_test?schema=public');
    expect(
      deriveDatabaseUrl('postgresql://u:p@db:5432/lamba_test?schema=public'),
    ).toBe('postgresql://u:p@db:5432/lamba_test?schema=public');
  });

  it('uses Redis db 15 on the same server', () => {
    expect(deriveRedisUrl('redis://localhost:6379')).toBe(
      'redis://localhost:6379/15',
    );
    expect(deriveRedisUrl('redis://:pw@cache:6380/2')).toBe(
      'redis://:pw@cache:6380/15',
    );
  });

  it('TEST_DATABASE_URL wins, and one not ending in _test is refused', () => {
    process.env.TEST_DATABASE_URL =
      'postgresql://lamba:lamba@localhost:5432/other_test';
    expect(resolveTestEnv().databaseName).toBe('other_test');

    process.env.TEST_DATABASE_URL =
      'postgresql://lamba:lamba@localhost:5432/lamba';
    expect(() => resolveTestEnv()).toThrow(/Refusing to run the e2e tests/);
  });
});
