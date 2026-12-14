import { HttpStatus } from '@nestjs/common';
import { inspect } from 'node:util';
import type { PrismaService } from '../../prisma/prisma.service';
import { AppException } from '../errors/app.exception';
import { Bytes, DecryptionError } from './aes-gcm';
import {
  CryptoService,
  USER_KEY_CACHE_SIZE,
  USER_KEY_TTL_MS,
} from './crypto.service';
import { createKeyring } from './master-key';

const keyring = createKeyring({ 1: Buffer.alloc(32, 9) }, 1);

function setup() {
  const rows = new Map<string, Bytes>();
  const findUnique = jest.fn(({ where }: { where: { id: string } }) =>
    Promise.resolve(
      rows.has(where.id) ? { dekWrapped: rows.get(where.id)! } : null,
    ),
  );
  const prisma = { user: { findUnique } } as unknown as PrismaService;
  const service = new CryptoService(prisma, keyring);
  const addUser = (id: string) => {
    const { wrapped } = service.createUserKey(id);
    rows.set(id, wrapped);
  };
  return { service, findUnique, addUser, rows };
}

describe('CryptoService', () => {
  afterEach(() => jest.useRealTimers());

  it('createUserKey gives a key and its wrapped form', async () => {
    const { service, rows } = setup();
    const { dek, wrapped } = service.createUserKey('u1');
    expect(dek).toHaveLength(32);
    expect(wrapped[0]).toBe(1);
    rows.set('u1', wrapped);
    const blob = await service.encryptFor('u1', 'hello', 'test');
    expect(await service.decryptFor('u1', blob, 'test')).toBe('hello');
  });

  it('reads the database once for repeated calls', async () => {
    const { service, findUnique, addUser } = setup();
    addUser('u1');
    const blob = await service.encryptFor('u1', 'Ẹ ṣé o 🙏🏾');
    await service.forUser('u1');
    expect(await service.decryptFor('u1', blob)).toBe('Ẹ ṣé o 🙏🏾');
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('shares one database read between concurrent calls', async () => {
    const { service, findUnique, addUser } = setup();
    addUser('u1');
    const keys = await Promise.all([
      service.forUser('u1'),
      service.forUser('u1'),
      service.forUser('u1'),
    ]);
    expect(new Set(keys).size).toBe(1);
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('expires a cached key after 5 minutes', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { service, findUnique, addUser } = setup();
    addUser('u1');
    await service.forUser('u1');
    jest.advanceTimersByTime(USER_KEY_TTL_MS - 1);
    await service.forUser('u1');
    expect(findUnique).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(2);
    await service.forUser('u1');
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('forget clears the cached key', async () => {
    const { service, findUnique, addUser, rows } = setup();
    addUser('u1');
    await service.forUser('u1');
    rows.delete('u1'); // the account was deleted
    service.forget('u1');
    await expect(service.forUser('u1')).rejects.toBeInstanceOf(AppException);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('forget during a load keeps the result out of the cache', async () => {
    const { service, findUnique, addUser } = setup();
    addUser('u1');
    const pending = service.forUser('u1');
    service.forget('u1');
    await pending;
    await service.forUser('u1');
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it('gives a clear error for an unknown user', async () => {
    const { service } = setup();
    const err = await service.forUser('nobody').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppException);
    expect((err as AppException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
    expect((err as AppException).error.code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('does not cache failures', async () => {
    const { service, findUnique, addUser } = setup();
    await expect(service.forUser('u1')).rejects.toBeInstanceOf(AppException);
    addUser('u1');
    await expect(service.forUser('u1')).resolves.toBeDefined();
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  it("one user's key can't read another user's data", async () => {
    const { service, addUser } = setup();
    addUser('u1');
    addUser('u2');
    const blob = await service.encryptFor('u1', 'private');
    await expect(service.decryptFor('u2', blob)).rejects.toBeInstanceOf(
      DecryptionError,
    );
  });

  it('keeps at most USER_KEY_CACHE_SIZE keys, dropping the least recently used', async () => {
    const { service, findUnique, addUser } = setup();
    for (let i = 0; i <= USER_KEY_CACHE_SIZE; i++) addUser(`u${i}`);
    await service.forUser('u0');
    for (let i = 1; i < USER_KEY_CACHE_SIZE; i++) {
      await service.forUser(`u${i}`);
    }
    await service.forUser('u0'); // now most recently used; u1 is the oldest
    await service.forUser(`u${USER_KEY_CACHE_SIZE}`); // evicts u1
    findUnique.mockClear();
    await service.forUser('u0');
    expect(findUnique).not.toHaveBeenCalled();
    await service.forUser('u1');
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('never prints or serializes the plain key', async () => {
    const { service, addUser } = setup();
    addUser('u1');
    const key = await service.forUser('u1');
    expect(JSON.stringify({ key })).toBe('{"key":"[UserKey]"}');
    expect(inspect(key)).toBe('[UserKey]');
    expect(`${String(key)}`).toBe('[UserKey]');
    expect(Object.keys(key)).toEqual([]);
  });

  describe('sealDetached / openDetached', () => {
    it('round-trips without any user key and never holds the plain text', () => {
      const { service, findUnique } = setup();
      const sealed = service.sealDetached('apple-refresh-token', 'ctx');
      expect(Object.keys(sealed).sort()).toEqual(['key', 'value']);
      expect(JSON.stringify(sealed)).not.toContain('apple-refresh-token');
      expect(service.openDetached(sealed, 'ctx')).toBe('apple-refresh-token');
      expect(findUnique).not.toHaveBeenCalled();
    });

    it('uses a new key each time', () => {
      const { service } = setup();
      const a = service.sealDetached('same', 'ctx');
      const b = service.sealDetached('same', 'ctx');
      expect(a.key).not.toBe(b.key);
      expect(a.value).not.toBe(b.value);
    });

    it('refuses a wrong context, another master key or a changed value', () => {
      const { service } = setup();
      const sealed = service.sealDetached('secret', 'ctx');
      expect(() => service.openDetached(sealed, 'other')).toThrow(
        DecryptionError,
      );
      const other = new CryptoService(
        {} as PrismaService,
        createKeyring({ 1: Buffer.alloc(32, 7) }, 1),
      );
      expect(() => other.openDetached(sealed, 'ctx')).toThrow(DecryptionError);
      const bytes = Buffer.from(sealed.value, 'base64');
      bytes[bytes.length - 1] ^= 1;
      expect(() =>
        service.openDetached(
          { ...sealed, value: bytes.toString('base64') },
          'ctx',
        ),
      ).toThrow(DecryptionError);
    });
  });
});
