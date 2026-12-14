import {
  BCRYPT_COST,
  PASSWORD_MESSAGES,
  checkPasswordStrength,
  commonPasswords,
  hashPassword,
  verifyPassword,
} from './password';

describe('hashPassword / verifyPassword', () => {
  it('hashes with bcrypt cost 12 and verifies', async () => {
    const hash = await hashPassword('Correct horse 42');
    expect(hash).toMatch(new RegExp(`^\\$2[aby]\\$${BCRYPT_COST}\\$`));
    expect(await verifyPassword('Correct horse 42', hash)).toBe(true);
    expect(await verifyPassword('correct horse 42', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('matches the same password in another Unicode form', async () => {
    const composed = 'Ọlọ́run mi'.normalize('NFC');
    const decomposed = composed.normalize('NFD');
    expect(decomposed).not.toBe(composed);
    const hash = await hashPassword(composed);
    expect(await verifyPassword(decomposed, hash)).toBe(true);
  });

  it('is false without a usable hash', async () => {
    expect(await verifyPassword('anything', null)).toBe(false);
    expect(await verifyPassword('anything', undefined)).toBe(false);
    expect(await verifyPassword('anything', 'not-a-bcrypt-hash')).toBe(false);
  });

  it('refuses to hash more than 72 bytes instead of truncating', async () => {
    await expect(hashPassword('a'.repeat(73))).rejects.toThrow(
      PASSWORD_MESSAGES.TOO_LONG,
    );
    const hash = await hashPassword('a'.repeat(72));
    expect(await verifyPassword(`${'a'.repeat(72)}extra`, hash)).toBe(false);
  });
});

describe('checkPasswordStrength', () => {
  it('accepts a decent password', () => {
    expect(checkPasswordStrength('blessed-morning-7')).toBeNull();
    expect(checkPasswordStrength('Ọpẹ́ ni fún Olúwa')).toBeNull();
  });

  it('needs at least 8 characters (not bytes)', () => {
    expect(checkPasswordStrength('a1b2c3d')).toBe(PASSWORD_MESSAGES.TOO_SHORT);
    expect(checkPasswordStrength('')).toBe(PASSWORD_MESSAGES.TOO_SHORT);
    // 4 emoji are 16 bytes but still only 4 characters.
    expect(checkPasswordStrength('🙏🙏🙏🙏')).toBe(PASSWORD_MESSAGES.TOO_SHORT);
  });

  it('rejects more than 72 bytes', () => {
    expect(checkPasswordStrength('x'.repeat(72))).toBeNull();
    expect(checkPasswordStrength('x'.repeat(73))).toBe(
      PASSWORD_MESSAGES.TOO_LONG,
    );
    // 20 emoji: 20 characters, 80 bytes.
    expect(checkPasswordStrength('🙏'.repeat(20))).toBe(
      PASSWORD_MESSAGES.TOO_LONG,
    );
  });

  it('rejects common passwords, ignoring case', () => {
    expect(checkPasswordStrength('password')).toBe(
      PASSWORD_MESSAGES.TOO_COMMON,
    );
    expect(checkPasswordStrength('Password1')).toBe(
      PASSWORD_MESSAGES.TOO_COMMON,
    );
    expect(checkPasswordStrength('12345678')).toBe(
      PASSWORD_MESSAGES.TOO_COMMON,
    );
    expect(checkPasswordStrength('QWERTYUIOP')).toBe(
      PASSWORD_MESSAGES.TOO_COMMON,
    );
  });

  it('loads the 10,000 common passwords once', () => {
    expect(commonPasswords().size).toBe(10_000);
    expect(commonPasswords()).toBe(commonPasswords());
  });

  it('rejects the email, its name part, or the name', () => {
    const details = { email: 'Ada.Lovelace@Example.com', name: 'Ada Lovelace' };
    expect(checkPasswordStrength('ada.lovelace@example.com', details)).toBe(
      PASSWORD_MESSAGES.SAME_AS_DETAILS,
    );
    expect(checkPasswordStrength('ADA.LOVELACE', details)).toBe(
      PASSWORD_MESSAGES.SAME_AS_DETAILS,
    );
    expect(checkPasswordStrength('adalovelace', details)).toBe(
      PASSWORD_MESSAGES.SAME_AS_DETAILS,
    );
    expect(checkPasswordStrength('ada-lovelace-1815', details)).toBeNull();
    expect(
      checkPasswordStrength('blessed-morning-7', { email: null, name: null }),
    ).toBeNull();
  });
});
