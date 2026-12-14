import {
  DecryptionError,
  HEADER_LENGTH,
  IV_LENGTH,
  KEY_LENGTH,
  VALUE_FORMAT_VERSION,
  decrypt,
  encrypt,
  generateDataKey,
  userDekAad,
} from './aes-gcm';
import { createKeyring, unwrapKey, wrapKey } from './master-key';

describe('aes-gcm value encryption', () => {
  const key = generateDataKey();

  it('makes 32-byte random data keys', () => {
    expect(key).toHaveLength(KEY_LENGTH);
    expect(generateDataKey().equals(key)).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['short', 'Lord, give me rest'],
    ['long', 'Thank you for today. '.repeat(5000)],
    ['emoji', '🙏🏾 Thank you Jesus ❤️‍🔥'],
    ['Yoruba diacritics', 'Ẹ ṣé o Olúwa, ọpẹ́ ni fún ọ. Ìbùkún'],
  ])('round trips %s text', (_label, text) => {
    expect(decrypt(key, encrypt(key, text))).toBe(text);
  });

  it('writes version | iv | tag | ciphertext', () => {
    const blob = encrypt(key, 'hello');
    expect(blob[0]).toBe(VALUE_FORMAT_VERSION);
    expect(VALUE_FORMAT_VERSION).toBe(1);
    expect(blob).toHaveLength(HEADER_LENGTH + Buffer.byteLength('hello'));
    expect(encrypt(key, '')).toHaveLength(HEADER_LENGTH);
  });

  it('never gives the same bytes twice for the same text', () => {
    const a = Buffer.from(encrypt(key, 'same'));
    const b = Buffer.from(encrypt(key, 'same'));
    expect(a.equals(b)).toBe(false);
    expect(
      a.subarray(1, 1 + IV_LENGTH).equals(b.subarray(1, 1 + IV_LENGTH)),
    ).toBe(false);
  });

  it('fails cleanly when any byte is changed', () => {
    const blob = encrypt(key, 'do not touch', 'prayerPoint.text');
    const regions = {
      version: 0,
      iv: 1,
      tag: 1 + IV_LENGTH,
      ciphertext: HEADER_LENGTH,
      lastByte: blob.length - 1,
    };
    for (const index of Object.values(regions)) {
      const bad = Uint8Array.from(blob);
      bad[index] ^= 0x01;
      expect(() => decrypt(key, bad, 'prayerPoint.text')).toThrow(
        DecryptionError,
      );
    }
  });

  it('fails cleanly for every single-byte change', () => {
    const blob = encrypt(key, 'abc');
    for (let i = 0; i < blob.length; i++) {
      const bad = Uint8Array.from(blob);
      bad[i] ^= 0x80;
      expect(() => decrypt(key, bad)).toThrow(DecryptionError);
    }
  });

  it('fails on truncated data', () => {
    const blob = encrypt(key, 'abc');
    expect(() => decrypt(key, blob.subarray(0, HEADER_LENGTH - 1))).toThrow(
      /too short/,
    );
    expect(() => decrypt(key, blob.subarray(0, blob.length - 1))).toThrow(
      DecryptionError,
    );
  });

  it('fails with the wrong key', () => {
    const blob = encrypt(key, 'mine');
    expect(() => decrypt(generateDataKey(), blob)).toThrow(DecryptionError);
  });

  it('binds the ciphertext to its context', () => {
    const blob = encrypt(key, 'mine', 'prayerPoint.text');
    expect(decrypt(key, blob, 'prayerPoint.text')).toBe('mine');
    expect(() => decrypt(key, blob, 'sermonNote.stoodOut')).toThrow(
      DecryptionError,
    );
    expect(() => decrypt(key, blob)).toThrow(DecryptionError);
  });

  it('error messages carry no key or plaintext', () => {
    const blob = encrypt(key, 'secret prayer');
    try {
      decrypt(generateDataKey(), blob);
      throw new Error('expected a failure');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toMatch(/^Could not decrypt/);
      expect(message).not.toContain('secret');
      expect(message).not.toContain(key.toString('base64'));
      expect(message).not.toContain(key.toString('hex'));
    }
  });

  it('rejects keys of the wrong size', () => {
    expect(() => encrypt(Buffer.alloc(16), 'x')).toThrow(/32 bytes/);
  });
});

describe('master key wrapping', () => {
  const master = createKeyring({ 1: Buffer.alloc(32, 1) }, 1);
  const AAD = userDekAad('u1');

  it('round trips a data key', () => {
    const dek = generateDataKey();
    const wrapped = wrapKey(dek, AAD, master);
    expect(wrapped[0]).toBe(1);
    expect(wrapped).toHaveLength(HEADER_LENGTH + KEY_LENGTH);
    expect(unwrapKey(wrapped, AAD, master).equals(dek)).toBe(true);
  });

  it('fails with the wrong master key', () => {
    const wrapped = wrapKey(generateDataKey(), AAD, master);
    const other = createKeyring({ 1: Buffer.alloc(32, 2) }, 1);
    expect(() => unwrapKey(wrapped, AAD, other)).toThrow(DecryptionError);
  });

  it('fails for an unknown master key version', () => {
    const wrapped = Uint8Array.from(wrapKey(generateDataKey(), AAD, master));
    wrapped[0] = 2;
    expect(() => unwrapKey(wrapped, AAD, master)).toThrow(/unknown master key/);
  });

  it('a wrapped key is not a valid value ciphertext and vice versa', () => {
    const masterKey = Buffer.alloc(32, 1);
    const wrapped = wrapKey(generateDataKey(), AAD, master);
    expect(() => decrypt(masterKey, wrapped)).toThrow(DecryptionError);
    const value = encrypt(masterKey, 'x'.repeat(32));
    expect(() => unwrapKey(value, AAD, master)).toThrow(DecryptionError);
  });

  it('unwraps with an older key after rotation', () => {
    const dek = generateDataKey();
    const wrappedV1 = wrapKey(dek, AAD, master);
    const rotated = createKeyring(
      { 1: Buffer.alloc(32, 1), 2: Buffer.alloc(32, 3) },
      2,
    );
    expect(unwrapKey(wrappedV1, AAD, rotated).equals(dek)).toBe(true);
    const wrappedV2 = wrapKey(dek, AAD, rotated);
    expect(wrappedV2[0]).toBe(2);
    expect(unwrapKey(wrappedV2, AAD, rotated).equals(dek)).toBe(true);
  });

  it('the AAD binds the wrapped key: another one fails', () => {
    const dek = generateDataKey();
    const wrapped = wrapKey(dek, AAD, master);
    for (const aad of [userDekAad('u2'), 'lamba:dek:v1', '', `${AAD} `]) {
      expect(() => unwrapKey(wrapped, aad, master)).toThrow(DecryptionError);
    }
    expect(unwrapKey(wrapped, AAD, master).equals(dek)).toBe(true);
    expect(() => userDekAad('')).toThrow(RangeError);
  });

  it('uses ENCRYPTION_MASTER_KEY by default', () => {
    const dek = generateDataKey();
    expect(unwrapKey(wrapKey(dek, AAD), AAD).equals(dek)).toBe(true);
    expect(() => unwrapKey(wrapKey(dek, AAD), AAD, master)).toThrow(
      DecryptionError,
    );
  });
});
