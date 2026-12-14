import { randomToken, safeEqual, sha256 } from './token';

describe('token helpers', () => {
  it('randomToken is 32 random bytes in base64url by default', () => {
    const token = randomToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(randomToken()).not.toBe(token);
    expect(Buffer.from(randomToken(16), 'base64url')).toHaveLength(16);
  });

  it('sha256 is lowercase hex', () => {
    expect(sha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256(Buffer.from('abc'))).toBe(sha256('abc'));
    expect(sha256('')).toHaveLength(64);
  });

  it('safeEqual compares in constant time, any lengths', () => {
    expect(safeEqual('same-token', 'same-token')).toBe(true);
    expect(safeEqual('same-token', 'same-tokeN')).toBe(false);
    expect(safeEqual('short', 'a much longer value')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
  });
});
