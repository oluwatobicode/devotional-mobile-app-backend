import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  Bytes,
  DecryptionError,
  encrypt,
  generateDataKey,
  HEADER_LENGTH,
  LEGACY_DEK_AAD,
  userDekAad,
} from './aes-gcm';
import { CryptoService, type DetachedSealed } from './crypto.service';
import { createKeyring, unwrapKey, wrapKey } from './master-key';

/**
 * Phase 2 adversarial: tampering with user values and detached seals.
 * (Happy paths and single-byte flips of plain values are in aes-gcm.spec.ts
 * and crypto.service.spec.ts.)
 */

const keyring = createKeyring({ 1: Buffer.alloc(32, 7) }, 1);
const otherKeyring = createKeyring({ 1: Buffer.alloc(32, 8) }, 1);

function setup(ring = keyring) {
  const rows = new Map<string, Bytes>();
  const updateMany = jest.fn(
    ({
      where,
      data,
    }: {
      where: { id: string; dekWrapped: { equals: Uint8Array } };
      data: { dekWrapped: Bytes };
    }) => {
      const row = rows.get(where.id);
      const match =
        row && Buffer.from(row).equals(Buffer.from(where.dekWrapped.equals));
      if (match) rows.set(where.id, data.dekWrapped);
      return Promise.resolve({ count: match ? 1 : 0 });
    },
  );
  const prisma = {
    user: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          rows.has(where.id) ? { dekWrapped: rows.get(where.id)! } : null,
        ),
      updateMany,
    },
  } as unknown as PrismaService;
  const service = new CryptoService(prisma, ring);
  const addUser = (id: string) =>
    rows.set(id, service.createUserKey(id).wrapped);
  return { service, addUser, rows, updateMany };
}

const CONTEXT = 'job.appleRevoke';

const flip = (b64: string, index: number): string => {
  const buf = Buffer.from(b64, 'base64');
  buf[index] ^= 0x01;
  return buf.toString('base64');
};

describe('crypto (adversarial)', () => {
  describe('user values', () => {
    it('a different user’s key can’t decrypt, in either direction', async () => {
      const { service, addUser } = setup();
      addUser('alice');
      addUser('bob');
      const blob = await service.encryptFor(
        'alice',
        'Healing for Mum',
        'prayerPoint.text',
      );
      await expect(
        service.decryptFor('bob', blob, 'prayerPoint.text'),
      ).rejects.toBeInstanceOf(DecryptionError);
      const back = await service.encryptFor('bob', 'mine', 'prayerPoint.text');
      await expect(
        service.decryptFor('alice', back, 'prayerPoint.text'),
      ).rejects.toBeInstanceOf(DecryptionError);
    });

    it('the AAD binds the context: a near-miss context, an empty one or the default all fail', async () => {
      const { service, addUser } = setup();
      addUser('alice');
      const blob = await service.encryptFor('alice', 'note', 'sermonNote');
      for (const context of [
        'sermonnote',
        'sermonNote ',
        '',
        undefined,
        'sermonNote\0',
      ]) {
        await expect(
          service.decryptFor('alice', blob, context),
        ).rejects.toBeInstanceOf(DecryptionError);
      }
      expect(await service.decryptFor('alice', blob, 'sermonNote')).toBe(
        'note',
      );
    });

    it('header and tag tampering, truncation and appended bytes all fail', async () => {
      const { service, addUser } = setup();
      addUser('alice');
      const blob = await service.encryptFor('alice', 'Ẹ ṣé o 🙏🏾', 'ctx');
      const variants: Uint8Array[] = [
        Uint8Array.from([2, ...blob.subarray(1)]), // version byte
        Uint8Array.from([0, ...blob.subarray(1)]),
        blob.subarray(0, HEADER_LENGTH), // header only, no ciphertext
        blob.subarray(0, blob.length - 1), // one byte short
        Uint8Array.from([...blob, 0]), // one byte extra
        new Uint8Array(0),
      ];
      for (const v of variants) {
        await expect(service.decryptFor('alice', v, 'ctx')).rejects.toThrow();
      }
    });

    it('a wrapped data key from another master key is refused', async () => {
      const mine = setup();
      const theirs = setup(otherKeyring);
      theirs.addUser('alice');
      mine.rows.set('alice', theirs.rows.get('alice')!);
      await expect(mine.service.forUser('alice')).rejects.toBeInstanceOf(
        DecryptionError,
      );
    });
  });

  describe('sealDetached / openDetached', () => {
    it('round-trips empty, unicode and large values, never carrying the plaintext', () => {
      const { service } = setup();
      for (const text of [
        '',
        'r.0123-apple-refresh',
        'Ẹ ṣé o 🙏🏾',
        'x'.repeat(65_536),
      ]) {
        const sealed = service.sealDetached(text, CONTEXT);
        if (text.length > 3) {
          expect(JSON.stringify(sealed)).not.toContain(text);
          expect(
            Buffer.from(sealed.value, 'base64').toString('latin1'),
          ).not.toContain(text);
        }
        expect(service.openDetached(sealed, CONTEXT)).toBe(text);
      }
    });

    it('any single-bit change in the key or the value fails', () => {
      const { service } = setup();
      const sealed = service.sealDetached('secret-token', CONTEXT);
      const keyLen = Buffer.from(sealed.key, 'base64').length;
      const valueLen = Buffer.from(sealed.value, 'base64').length;
      for (let i = 0; i < keyLen; i++) {
        expect(() =>
          service.openDetached(
            { ...sealed, key: flip(sealed.key, i) },
            CONTEXT,
          ),
        ).toThrow(DecryptionError);
      }
      for (let i = 0; i < valueLen; i++) {
        expect(() =>
          service.openDetached(
            { ...sealed, value: flip(sealed.value, i) },
            CONTEXT,
          ),
        ).toThrow(DecryptionError);
      }
    });

    it('swapping halves between two seals, a wrong context or another master key fails', () => {
      const { service } = setup();
      const other = setup(otherKeyring).service;
      const a = service.sealDetached('token-a', CONTEXT);
      const b = service.sealDetached('token-b', CONTEXT);
      const bad: [DetachedSealed, string, CryptoService][] = [
        [{ key: a.key, value: b.value }, CONTEXT, service],
        [{ key: b.key, value: a.value }, CONTEXT, service],
        [a, 'job.other', service],
        [a, '', service],
        [a, CONTEXT, other],
        [{ key: '', value: a.value }, CONTEXT, service],
        [{ key: a.key, value: '' }, CONTEXT, service],
        [{ key: 'not base64 at all!!', value: a.value }, CONTEXT, service],
      ];
      for (const [sealed, context, svc] of bad) {
        expect(() => svc.openDetached(sealed, context)).toThrow();
      }
      expect(service.openDetached(a, CONTEXT)).toBe('token-a');
    });

    it('a user’s value ciphertext can’t be opened as a detached seal under its own context', async () => {
      const { service, addUser, rows } = setup();
      addUser('alice');
      const value = await service.encryptFor(
        'alice',
        'r.apple',
        'authIdentity.appleRefreshToken',
      );
      // Even pairing it with the user's own wrapped key: the contexts differ.
      expect(() =>
        service.openDetached(
          {
            key: Buffer.from(rows.get('alice')!).toString('base64'),
            value: Buffer.from(value).toString('base64'),
          },
          CONTEXT,
        ),
      ).toThrow(DecryptionError);
    });

    it('a user’s wrapped data key is not accepted as a detached key (separate AAD)', async () => {
      const { service, addUser, rows } = setup();
      addUser('alice');
      const value = await service.encryptFor('alice', 'r.apple', CONTEXT);
      expect(() =>
        service.openDetached(
          {
            key: Buffer.from(rows.get('alice')!).toString('base64'),
            value: Buffer.from(value).toString('base64'),
          },
          CONTEXT,
        ),
      ).toThrow(DecryptionError);
    });

    it('nor is an old v1-wrapped user key (`lamba:dek:v1`)', () => {
      const { service } = setup();
      const dek = generateDataKey();
      const value = encrypt(dek, 'r.apple', CONTEXT);
      expect(() =>
        service.openDetached(
          {
            key: Buffer.from(wrapKey(dek, LEGACY_DEK_AAD, keyring)).toString(
              'base64',
            ),
            value: Buffer.from(value).toString('base64'),
          },
          CONTEXT,
        ),
      ).toThrow(DecryptionError);
    });
  });

  describe('wrapped user keys are bound to their user', () => {
    it('user A’s wrapped key fails under user B’s id', async () => {
      const { service, addUser, rows } = setup();
      addUser('alice');
      addUser('bob');
      const forAlice = await service.encryptFor('alice', 'mine', 'ctx');
      // Someone with database access copies Alice's key onto Bob's row.
      rows.set('bob', rows.get('alice')!);
      service.forget('bob');
      await expect(service.forUser('bob')).rejects.toBeInstanceOf(
        DecryptionError,
      );
      await expect(
        service.decryptFor('bob', forAlice, 'ctx'),
      ).rejects.toBeInstanceOf(DecryptionError);
      expect(await service.decryptFor('alice', forAlice, 'ctx')).toBe('mine');
    });

    it('a detached one-off key is not accepted as a user key', async () => {
      const { service, rows } = setup();
      const sealed = service.sealDetached('x', CONTEXT);
      rows.set('mallory', Buffer.from(sealed.key, 'base64'));
      await expect(service.forUser('mallory')).rejects.toBeInstanceOf(
        DecryptionError,
      );
    });

    it('a legacy v1-wrapped key still opens, and is rewrapped for its user on first read', async () => {
      const { service, rows, updateMany } = setup();
      const dek = generateDataKey();
      const legacy = wrapKey(dek, LEGACY_DEK_AAD, keyring);
      rows.set('old-user', legacy);
      const blob = encrypt(dek, 'from before', 'ctx');

      expect(await service.decryptFor('old-user', blob, 'ctx')).toBe(
        'from before',
      );
      expect(updateMany).toHaveBeenCalledTimes(1);
      const rewrapped = rows.get('old-user')!;
      expect(Buffer.from(rewrapped).equals(Buffer.from(legacy))).toBe(false);
      // Now bound to the user: it unwraps with the v2 AAD only.
      expect(
        unwrapKey(rewrapped, userDekAad('old-user'), keyring).equals(dek),
      ).toBe(true);
      expect(() => unwrapKey(rewrapped, LEGACY_DEK_AAD, keyring)).toThrow(
        DecryptionError,
      );
      // A fresh read uses the rewrapped key, without rewrapping again.
      service.forget('old-user');
      expect(await service.decryptFor('old-user', blob, 'ctx')).toBe(
        'from before',
      );
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('a failed rewrap doesn’t fail the read', async () => {
      const { service, rows, updateMany } = setup();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      updateMany.mockRejectedValueOnce(new Error('db down'));
      const dek = generateDataKey();
      rows.set('old-user', wrapKey(dek, LEGACY_DEK_AAD, keyring));
      const blob = encrypt(dek, 'still here', 'ctx');
      expect(await service.decryptFor('old-user', blob, 'ctx')).toBe(
        'still here',
      );
      jest.restoreAllMocks();
    });
  });
});
