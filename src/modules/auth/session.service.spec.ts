import type { RedisService } from '../../redis/redis.service';
import { SESSION_TTL_SEC } from './auth.constants';
import {
  isTouchDue,
  SessionService,
  type SessionRecord,
} from './session.service';

/** A stand-in Redis client that records what a MULTI would run. */
function fakeRedis() {
  const ops: unknown[][] = [];
  const tx = {
    set: (...args: unknown[]) => (ops.push(['set', ...args]), tx),
    expire: (...args: unknown[]) => (ops.push(['expire', ...args]), tx),
    sadd: (...args: unknown[]) => (ops.push(['sadd', ...args]), tx),
    srem: (...args: unknown[]) => (ops.push(['srem', ...args]), tx),
    del: (...args: unknown[]) => (ops.push(['del', ...args]), tx),
    exec: () => Promise.resolve([]),
  };
  const redis = { client: { multi: () => tx } } as unknown as RedisService;
  return { redis, ops };
}

describe('SessionService.touch (sliding TTL)', () => {
  const t0 = new Date('2026-12-12T10:00:00Z');
  const session: SessionRecord = {
    userId: 'u1',
    createdAt: t0.toISOString(),
    lastSeenAt: t0.toISOString(),
  };
  const later = (ms: number) => new Date(t0.getTime() + ms);

  it('isTouchDue: not within the hour, yes from the hour on', () => {
    expect(isTouchDue(session.lastSeenAt, later(0))).toBe(false);
    expect(isTouchDue(session.lastSeenAt, later(59 * 60_000))).toBe(false);
    expect(isTouchDue(session.lastSeenAt, later(60 * 60_000))).toBe(true);
    expect(isTouchDue('garbage', later(0))).toBe(true);
  });

  it('writes nothing when the session was seen less than an hour ago', async () => {
    const { redis, ops } = fakeRedis();
    const sessions = new SessionService(redis);
    await expect(
      sessions.touch('s1', session, later(30 * 60_000)),
    ).resolves.toBe(false);
    expect(ops).toEqual([]);
  });

  it('after an hour, extends the session and the user’s session set to 30 days, without recreating a revoked session', async () => {
    const { redis, ops } = fakeRedis();
    const sessions = new SessionService(redis);
    const now = later(61 * 60_000);
    await expect(sessions.touch('s1', session, now)).resolves.toBe(true);

    expect(ops).toEqual([
      [
        'set',
        'session:s1',
        JSON.stringify({ ...session, lastSeenAt: now.toISOString() }),
        'EX',
        SESSION_TTL_SEC,
        'XX',
      ],
      ['expire', 'user-sessions:u1', SESSION_TTL_SEC],
    ]);
    expect(SESSION_TTL_SEC).toBe(30 * 24 * 60 * 60);
  });

  it('create stores only the user, times and device (trimmed), never tokens', async () => {
    const { redis, ops } = fakeRedis();
    const sessions = new SessionService(redis);
    const { sessionId, session: created } = await sessions.create(
      'u1',
      { userAgent: ' Lamba/2.0 ', platform: 'IOS', appVersion: '' },
      t0,
    );
    expect(created).toEqual({
      userId: 'u1',
      createdAt: t0.toISOString(),
      lastSeenAt: t0.toISOString(),
      userAgent: 'Lamba/2.0',
      platform: 'ios',
    });
    expect(ops).toEqual([
      [
        'set',
        `session:${sessionId}`,
        JSON.stringify(created),
        'EX',
        SESSION_TTL_SEC,
      ],
      ['sadd', 'user-sessions:u1', sessionId],
      ['expire', 'user-sessions:u1', SESSION_TTL_SEC],
    ]);
  });
});
