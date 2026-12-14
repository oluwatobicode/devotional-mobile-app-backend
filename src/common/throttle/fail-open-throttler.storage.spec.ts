import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { FailOpenThrottlerStorage } from './fail-open-throttler.storage';

describe('FailOpenThrottlerStorage', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const inner = (impl: ThrottlerStorage['increment']): ThrottlerStorage => ({
    increment: jest.fn(impl),
  });

  it('passes the store’s answer through, including a block', async () => {
    const record = {
      totalHits: 121,
      timeToExpire: 30,
      isBlocked: true,
      timeToBlockExpire: 30,
    };
    const storage = new FailOpenThrottlerStorage(
      inner(() => Promise.resolve(record)),
    );
    await expect(
      storage.increment('k', 60_000, 120, 60_000, 'default'),
    ).resolves.toEqual(record);
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets the request through when the store fails', async () => {
    const storage = new FailOpenThrottlerStorage(
      inner(() => Promise.reject(new Error('ECONNREFUSED'))),
    );
    await expect(
      storage.increment('k', 60_000, 120, 60_000, 'default'),
    ).resolves.toMatchObject({ isBlocked: false, totalHits: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });

  it('lets the request through when the store hangs', async () => {
    const storage = new FailOpenThrottlerStorage(
      inner(() => new Promise(() => undefined)),
      20,
    );
    await expect(
      storage.increment('k', 60_000, 120, 60_000, 'default'),
    ).resolves.toMatchObject({ isBlocked: false });
  });

  it('warns at most once a minute', async () => {
    jest.useFakeTimers({ now: 0, doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const storage = new FailOpenThrottlerStorage(
        inner(() => Promise.reject(new Error('down'))),
      );
      for (let i = 0; i < 5; i++) {
        await storage.increment('k', 60_000, 120, 60_000, 'default');
      }
      expect(warn).toHaveBeenCalledTimes(1);
      jest.setSystemTime(60_001);
      await storage.increment('k', 60_000, 120, 60_000, 'default');
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
