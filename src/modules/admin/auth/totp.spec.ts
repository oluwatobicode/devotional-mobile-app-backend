import {
  base32Decode,
  base32Encode,
  hotp,
  otpauthUri,
  totp,
  totpStep,
  verifyTotp,
  type TotpAlgorithm,
} from './totp';

describe('HOTP (RFC 4226 Appendix D test values)', () => {
  const secret = Buffer.from('12345678901234567890', 'ascii');
  const expected = [
    '755224',
    '287082',
    '359152',
    '969429',
    '338314',
    '254676',
    '287922',
    '162583',
    '399871',
    '520489',
  ];

  it.each(expected.map((code, counter) => [counter, code]))(
    'counter %i → %s',
    (counter, code) => {
      expect(hotp(secret, counter)).toBe(code);
    },
  );
});

describe('TOTP (RFC 6238 Appendix B test vectors)', () => {
  // The RFC's seeds: the ASCII digits repeated to the hash's block length.
  const seeds: Record<TotpAlgorithm, Buffer> = {
    sha1: Buffer.from('12345678901234567890', 'ascii'),
    sha256: Buffer.from('12345678901234567890123456789012', 'ascii'),
    sha512: Buffer.from(
      '1234567890123456789012345678901234567890123456789012345678901234',
      'ascii',
    ),
  };
  const vectors: [number, string, TotpAlgorithm][] = [
    [59, '94287082', 'sha1'],
    [59, '46119246', 'sha256'],
    [59, '90693936', 'sha512'],
    [1111111109, '07081804', 'sha1'],
    [1111111109, '68084774', 'sha256'],
    [1111111109, '25091201', 'sha512'],
    [1111111111, '14050471', 'sha1'],
    [1111111111, '67062674', 'sha256'],
    [1111111111, '99943326', 'sha512'],
    [1234567890, '89005924', 'sha1'],
    [1234567890, '91819424', 'sha256'],
    [1234567890, '93441116', 'sha512'],
    [2000000000, '69279037', 'sha1'],
    [2000000000, '90698825', 'sha256'],
    [2000000000, '38618901', 'sha512'],
    [20000000000, '65353130', 'sha1'],
    [20000000000, '77737706', 'sha256'],
    [20000000000, '47863826', 'sha512'],
  ];

  it.each(vectors)('T = %i s → %s (%s)', (seconds, code, algorithm) => {
    expect(
      totp(seeds[algorithm], seconds * 1000, { digits: 8, algorithm }),
    ).toBe(code);
  });

  it('accepts the RFC codes through verifyTotp at their own time', () => {
    for (const [seconds, code, algorithm] of vectors) {
      const step = verifyTotp(seeds[algorithm], code, seconds * 1000, {
        digits: 8,
        algorithm,
        window: 0,
      });
      expect(step).toBe(totpStep(seconds * 1000));
    }
  });
});

describe('verifyTotp', () => {
  const secret = Buffer.from('12345678901234567890', 'ascii');
  const now = 1_765_000_000_000;

  it('accepts the current code and returns its step', () => {
    expect(verifyTotp(secret, totp(secret, now), now)).toBe(totpStep(now));
  });

  it('accepts one step either side, not two', () => {
    const prev = totp(secret, now - 30_000);
    const next = totp(secret, now + 30_000);
    const old = totp(secret, now - 60_000);
    expect(verifyTotp(secret, prev, now)).toBe(totpStep(now) - 1);
    expect(verifyTotp(secret, next, now)).toBe(totpStep(now) + 1);
    // (Could collide with a code in the window by chance; this one doesn't.)
    if (![prev, next, totp(secret, now)].includes(old)) {
      expect(verifyTotp(secret, old, now)).toBeNull();
    }
  });

  it('refuses a wrong code, and anything that is not 6 digits', () => {
    const right = totp(secret, now);
    const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, '0');
    expect(verifyTotp(secret, wrong, now)).toBeNull();
    for (const bad of [
      '',
      '12345',
      '1234567',
      'abcdef',
      ` ${right}`,
      '12 456',
    ]) {
      expect(verifyTotp(secret, bad, now)).toBeNull();
    }
  });

  it('a different secret gives a different code', () => {
    const other = Buffer.from('09876543210987654321', 'ascii');
    expect(verifyTotp(other, totp(secret, now), now, { window: 0 })).toBeNull();
  });
});

describe('base32 (RFC 4648 section 10)', () => {
  const cases: [string, string][] = [
    ['', ''],
    ['f', 'MY'],
    ['fo', 'MZXQ'],
    ['foo', 'MZXW6'],
    ['foob', 'MZXW6YQ'],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI'],
  ];

  it.each(cases)('%j ↔ %s', (plain, encoded) => {
    expect(base32Encode(Buffer.from(plain))).toBe(encoded);
    expect(base32Decode(encoded).toString()).toBe(plain);
  });

  it('decodes lower case, spaces and padding; refuses other characters', () => {
    expect(base32Decode('mzxw 6ytb oi======').toString()).toBe('foobar');
    expect(() => base32Decode('MZXW1')).toThrow(RangeError);
  });
});

describe('otpauthUri', () => {
  it('builds the URI authenticator apps read', () => {
    const uri = otpauthUri({
      issuer: 'Lamba Admin',
      account: 'ada@lamba.app',
      secret: Buffer.from('foobar'),
    });
    expect(uri).toBe(
      'otpauth://totp/Lamba%20Admin:ada%40lamba.app?secret=MZXW6YTBOI&issuer=Lamba+Admin&algorithm=SHA1&digits=6&period=30',
    );
  });
});
