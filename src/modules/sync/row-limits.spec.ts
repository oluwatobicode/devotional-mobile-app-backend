import type { Prisma } from '../../generated/prisma/client';
import { SYNC_ROW_LIMITS } from './appliers/applier';
import { rowReserver } from './sync.service';

// block 6.4 (M4): per-user caps on prayer points and sessions
describe('rowReserver', () => {
  function fakeTx(points: number, sessions: number) {
    const count = {
      point: jest.fn(() => Promise.resolve(points)),
      session: jest.fn(() => Promise.resolve(sessions)),
    };
    const tx = {
      prayerPoint: { count: count.point },
      prayerSession: { count: count.session },
    } as unknown as Prisma.TransactionClient;
    return { tx, count };
  }

  it('counts each type once per push, then tracks new rows up to the cap', async () => {
    const { tx, count } = fakeTx(SYNC_ROW_LIMITS.prayerPoint - 2, 0);
    const reserve = rowReserver(tx, 'u1');
    expect(await reserve('prayerPoint')).toBe(true);
    expect(await reserve('prayerPoint')).toBe(true);
    expect(await reserve('prayerPoint')).toBe(false);
    expect(await reserve('prayerPoint')).toBe(false);
    expect(count.point).toHaveBeenCalledTimes(1);
    expect(count.session).not.toHaveBeenCalled();
  });

  it('types have their own counts', async () => {
    const { tx, count } = fakeTx(SYNC_ROW_LIMITS.prayerPoint, 5);
    const reserve = rowReserver(tx, 'u1');
    expect(await reserve('prayerPoint')).toBe(false);
    expect(await reserve('prayerSession')).toBe(true);
    expect(count.session).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  });

  it('caps sit far above six months of heavy use (25 points, 80 sessions)', () => {
    expect(SYNC_ROW_LIMITS.prayerPoint).toBeGreaterThanOrEqual(25 * 2 * 50);
    expect(SYNC_ROW_LIMITS.prayerSession).toBeGreaterThanOrEqual(80 * 2 * 50);
  });
});
