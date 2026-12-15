import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DecryptionError } from '../../common/crypto/aes-gcm';
import type { CryptoService } from '../../common/crypto/crypto.service';
import { UserKey } from '../../common/crypto/user-key';
import {
  decodeInboxCursor,
  encodeInboxCursor,
} from '../notifications/dto/inbox.dto';
import {
  openByAuthor,
  openShared,
  pageOf,
  sealShared,
  SHARED_TEXT_CONTEXT,
  sharedPageQuerySchema,
} from './shared-text';

const keys = new Map([
  ['ada', new UserKey(randomBytes(32))],
  ['bisi', new UserKey(randomBytes(32))],
]);
const crypto = (failFor: Record<string, Error> = {}) => {
  const forUser = jest.fn((userId: string) =>
    failFor[userId]
      ? Promise.reject(failFor[userId])
      : Promise.resolve(keys.get(userId)!),
  );
  return { service: { forUser } as unknown as CryptoService, forUser };
};
const row = (id: string, userId: string, text = `text of ${id}`) => ({
  id,
  userId,
  textEnc: sealShared(keys.get(userId)!, text, SHARED_TEXT_CONTEXT.requestText),
});
const open = (r: ReturnType<typeof row>, key: UserKey) =>
  openShared(key, r.textEnc, SHARED_TEXT_CONTEXT.requestText);

describe('shared text (block 4.8)', () => {
  let errors: jest.SpyInstance;
  beforeEach(() => {
    errors = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => errors.mockRestore());

  it('contexts keep a ciphertext in its own column', () => {
    const key = keys.get('ada')!;
    const sealed = sealShared(key, 'x', SHARED_TEXT_CONTEXT.testimonyText);
    expect(() =>
      openShared(key, sealed, SHARED_TEXT_CONTEXT.testimonyAnswered),
    ).toThrow(DecryptionError);
    expect(new Set(Object.values(SHARED_TEXT_CONTEXT)).size).toBe(3);
  });

  it('loads each author’s key once and leaves out rows that don’t decrypt', async () => {
    const { service, forUser } = crypto();
    const bad = row('r2', 'ada');
    bad.textEnc[bad.textEnc.length - 1] ^= 0xff;
    const out = await openByAuthor(
      'circleRequest',
      [row('r1', 'ada'), bad, row('r3', 'bisi')],
      service,
      open,
    );
    expect(out).toEqual(['text of r1', 'text of r3']);
    expect(forUser).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledWith(
      'Left circleRequest r2 out of a list: DecryptionError',
    );
  });

  it('an author whose key fails loses their rows only; other errors fail the list', async () => {
    const { service } = crypto({ ada: new DecryptionError() });
    expect(
      await openByAuthor(
        'testimony',
        [row('t1', 'ada'), row('t2', 'bisi')],
        service,
        open,
      ),
    ).toEqual(['text of t2']);

    const down = crypto({ ada: new Error('database is down') });
    await expect(
      openByAuthor('testimony', [row('t1', 'ada')], down.service, open),
    ).rejects.toThrow('database is down');
    await expect(
      openByAuthor('testimony', [row('t1', 'ada')], crypto().service, () => {
        throw new TypeError('a bug');
      }),
    ).rejects.toThrow(TypeError);
  });

  it('pages: limit + 1 rows give a cursor at the last one shown', () => {
    const rows = [3, 2, 1].map((n) => ({
      id: `id-${n}`,
      createdAt: new Date(Date.UTC(2026, 11, n)),
    }));
    const page = pageOf(rows, 2);
    expect(page.rows.map((r) => r.id)).toEqual(['id-3', 'id-2']);
    expect(decodeInboxCursor(page.nextCursor!)).toEqual({
      id: 'id-2',
      createdAt: rows[1].createdAt,
    });
    expect(pageOf(rows, 3).nextCursor).toBeNull();
  });

  it('page query: 1–50, default 20, a bad cursor is a friendly error', () => {
    expect(sharedPageQuerySchema.parse({})).toEqual({ limit: 20 });
    const cursor = encodeInboxCursor({ id: 'x', createdAt: new Date(0) });
    expect(sharedPageQuerySchema.parse({ cursor, limit: '5' })).toEqual({
      cursor: { id: 'x', createdAt: new Date(0) },
      limit: 5,
    });
    expect(sharedPageQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(sharedPageQuerySchema.safeParse({ cursor: 'nope' }).success).toBe(
      false,
    );
  });
});
