import { UserThrottlerGuard } from './user-throttler.guard';

describe('UserThrottlerGuard tracker', () => {
  const guard = Object.create(
    UserThrottlerGuard.prototype,
  ) as UserThrottlerGuard;
  const track = (req: Record<string, unknown>) =>
    (
      guard as unknown as {
        getTracker(r: Record<string, unknown>): Promise<string>;
      }
    ).getTracker(req);

  it('counts signed-in requests per user, whatever the IP', async () => {
    await expect(
      track({ ip: '1.1.1.1', auth: { userId: 'u1', sessionId: 's1' } }),
    ).resolves.toBe('user:u1');
    await expect(
      track({ ip: '2.2.2.2', auth: { userId: 'u1', sessionId: 's2' } }),
    ).resolves.toBe('user:u1');
  });

  it('counts other requests per IP', async () => {
    await expect(track({ ip: '1.1.1.1' })).resolves.toBe('ip:1.1.1.1');
    await expect(track({ ip: '::ffff:1.1.1.1' })).resolves.toBe('ip:1.1.1.1');
  });

  it('counts an IPv6 /64 as one address', async () => {
    const a = await track({ ip: '2001:db8:85a3:1::1' });
    expect(a).toBe('ip:2001:db8:85a3:1::/64');
    await expect(track({ ip: '2001:db8:85a3:1:ffff::9' })).resolves.toBe(a);
    await expect(track({ ip: '2001:db8:85a3:2::1' })).resolves.not.toBe(a);
  });
});
