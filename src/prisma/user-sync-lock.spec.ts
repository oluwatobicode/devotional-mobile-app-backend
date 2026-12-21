import { Prisma } from '../generated/prisma/client';
import { isLockTimeout } from './prisma.service';

// block 6.4: the sync lock wait ends with Postgres 55P03, answered 503 SERVER_BUSY
describe('isLockTimeout', () => {
  it('spots Postgres 55P03 as the pg adapter reports it', () => {
    const err = new Prisma.PrismaClientKnownRequestError(
      'Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`',
      {
        code: 'P2010',
        clientVersion: 'test',
        meta: { driverAdapterError: { cause: { code: '55P03' } } },
      },
    );
    expect(isLockTimeout(err)).toBe(true);
  });

  it('ignores other errors', () => {
    expect(isLockTimeout(new Error('deadlock detected'))).toBe(false);
    expect(isLockTimeout('55')).toBe(false);
  });
});
