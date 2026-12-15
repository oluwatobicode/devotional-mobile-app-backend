import { ipBucket } from './invite-ip-throttle.guard';

describe('ipBucket (invite look-up and accept, per IP)', () => {
  it('keeps IPv4 addresses as they are, and unwraps IPv4-mapped IPv6', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipBucket('::FFFF:10.0.0.1')).toBe('10.0.0.1');
  });

  it('counts an IPv6 address by its /64, however it is written', () => {
    const bucket = '2001:db8:85a3:1::/64';
    expect(ipBucket('2001:db8:85a3:1:abcd:ef01:2345:6789')).toBe(bucket);
    expect(ipBucket('2001:0db8:85a3:0001:0000:0000:0000:0001')).toBe(bucket);
    expect(ipBucket('2001:db8:85a3:1::1')).toBe(bucket);
    expect(ipBucket('2001:DB8:85A3:1::FFFF')).toBe(bucket);
    expect(ipBucket('2001:db8:85a3:1::1%en0')).toBe(bucket);
    // Another /64 is another bucket.
    expect(ipBucket('2001:db8:85a3:2::1')).toBe('2001:db8:85a3:2::/64');
  });

  it('handles short forms', () => {
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket('2001:db8::')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('fe80::1')).toBe('fe80:0:0:0::/64');
  });

  it('no address: one shared bucket', () => {
    expect(ipBucket(undefined)).toBe('unknown');
    expect(ipBucket('')).toBe('unknown');
  });
});
