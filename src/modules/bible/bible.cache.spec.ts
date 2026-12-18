import { Logger } from '@nestjs/common';
import type { RedisService } from '../../redis/redis.service';
import { BibleCache } from './bible.cache';

// in-memory stand-in for the redis client; `down` makes every call fail
class FakeRedis {
  store = new Map<string, { value: string; ex: number }>();
  down = false;
  get = jest.fn((key: string) =>
    this.down
      ? Promise.reject(new Error('connection refused'))
      : Promise.resolve(this.store.get(key)?.value ?? null),
  );
  set = jest.fn((key: string, value: string, _ex: 'EX', seconds: number) => {
    if (this.down) return Promise.reject(new Error('connection refused'));
    this.store.set(key, { value, ex: seconds });
    return Promise.resolve('OK');
  });
}

describe('BibleCache', () => {
  let redis: FakeRedis;
  let cache: BibleCache;
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    redis = new FakeRedis();
    cache = new BibleCache({ client: redis } as unknown as RedisService);
  });
  afterEach(() => jest.restoreAllMocks());

  it('miss: loads, stores for min(upstream ttl, cap), returns the value', async () => {
    const load = jest
      .fn()
      .mockResolvedValue({ data: { a: 1 }, ttlSeconds: 86_400 });
    const res = await cache.through('k', 3_600, load);
    expect(res).toEqual({ value: { a: 1 }, ttlSeconds: 3_600 });
    expect(load).toHaveBeenCalledTimes(1);
    expect(redis.store.get('k')?.ex).toBe(3_600);
  });

  it('upstream ttl shorter than the cap wins', async () => {
    const load = jest.fn().mockResolvedValue({ data: 'x', ttlSeconds: 600 });
    await cache.through('k', 30 * 86_400, load);
    expect(redis.store.get('k')?.ex).toBe(600);
  });

  it('hit: second call does not load, ttl counts down', async () => {
    const load = jest.fn().mockResolvedValue({ data: 'x', ttlSeconds: 600 });
    await cache.through('k', 3_600, load);
    const hit = await cache.get<string>('k', Date.now() + 100_000);
    expect(hit).toEqual({ value: 'x', ttlSeconds: 500 });
    const again = await cache.through('k', 3_600, load);
    expect(again.value).toBe('x');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('ttl 0 (no max-age, private, no-store) stores nothing', async () => {
    const load = jest.fn().mockResolvedValue({ data: 'x', ttlSeconds: 0 });
    const res = await cache.through('k', 3_600, load);
    expect(res).toEqual({ value: 'x', ttlSeconds: 0 });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('errors are never cached', async () => {
    const load = jest
      .fn()
      .mockRejectedValueOnce(new Error('upstream down'))
      .mockResolvedValueOnce({ data: 'x', ttlSeconds: 60 });
    await expect(cache.through('k', 3_600, load)).rejects.toThrow(
      'upstream down',
    );
    expect(redis.set).not.toHaveBeenCalled();
    expect((await cache.through('k', 3_600, load)).value).toBe('x');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('redis down: loads from upstream and still answers', async () => {
    redis.down = true;
    const load = jest.fn().mockResolvedValue({ data: 'x', ttlSeconds: 60 });
    await expect(cache.through('k', 3_600, load)).resolves.toEqual({
      value: 'x',
      ttlSeconds: 60,
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(redis.get).toHaveBeenCalled();
    expect(redis.set).toHaveBeenCalled();
  });

  it('a slow redis is treated as down', async () => {
    jest.useFakeTimers();
    try {
      redis.get.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = cache.get('k');
      jest.advanceTimersByTime(600);
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a corrupt or expired entry is a miss', async () => {
    redis.store.set('bad', { value: '{not json', ex: 60 });
    expect(await cache.get('bad')).toBeNull();
    redis.store.set('old', {
      value: JSON.stringify({ value: 'x', expiresAt: Date.now() - 1 }),
      ex: 60,
    });
    expect(await cache.get('old')).toBeNull();
  });
});
