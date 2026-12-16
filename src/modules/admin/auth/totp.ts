import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Time-based one-time passwords for staff two-factor sign-in (block 5.2):
 * RFC 4226 (HOTP) and RFC 6238 (TOTP) with `node:crypto` only, checked
 * against the RFCs' test vectors in totp.spec.ts. Pure functions: no Nest,
 * no I/O. Authenticator apps (Google Authenticator, 1Password, Authy…) use
 * the defaults: SHA-1, 6 digits, 30-second steps.
 */

export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

export interface TotpOptions {
  /** Seconds per step. Default 30. */
  stepSec?: number;
  /** Code length. Default 6. */
  digits?: number;
  algorithm?: TotpAlgorithm;
}

export const TOTP_STEP_SEC = 30;
export const TOTP_DIGITS = 6;
/** 160 bits, as RFC 4226 recommends for HMAC-SHA1. */
export const TOTP_SECRET_BYTES = 20;
/**
 * Steps accepted either side of now: one (±30 s) for clock drift and the
 * time it takes to type the code.
 */
export const TOTP_WINDOW = 1;

/** A new random secret. */
export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** RFC 4226: the HOTP value for `counter`, zero-padded to `digits`. */
export function hotp(
  secret: Uint8Array,
  counter: number | bigint,
  digits = TOTP_DIGITS,
  algorithm: TotpAlgorithm = 'sha1',
): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(algorithm, secret).update(message).digest();
  // Dynamic truncation (RFC 4226 section 5.3).
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The time step a moment falls in (RFC 6238 `T`, with T0 = 0). */
export function totpStep(timeMs: number, stepSec = TOTP_STEP_SEC): number {
  return Math.floor(timeMs / 1000 / stepSec);
}

/** RFC 6238: the code at `timeMs`. */
export function totp(
  secret: Uint8Array,
  timeMs: number,
  options: TotpOptions = {},
): string {
  return hotp(
    secret,
    totpStep(timeMs, options.stepSec),
    options.digits ?? TOTP_DIGITS,
    options.algorithm,
  );
}

/**
 * Checks a code typed by a person. Returns the step it matched (so the
 * caller can refuse that step, or an earlier one, next time: replays), or
 * null. Tries every step in the window, comparing in constant time, so the
 * time taken doesn't say which step matched.
 */
export function verifyTotp(
  secret: Uint8Array,
  code: string,
  timeMs: number,
  options: TotpOptions & { window?: number } = {},
): number | null {
  const digits = options.digits ?? TOTP_DIGITS;
  if (!new RegExp(`^\\d{${digits}}$`).test(code)) return null;
  const window = options.window ?? TOTP_WINDOW;
  const now = totpStep(timeMs, options.stepSec);
  const given = Buffer.from(code);
  let matched: number | null = null;
  for (let step = now - window; step <= now + window; step++) {
    if (step < 0) continue;
    const expected = Buffer.from(hotp(secret, step, digits, options.algorithm));
    // Keep the latest match, without stopping early.
    if (timingSafeEqual(expected, given)) matched = step;
  }
  return matched;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding: how authenticator apps take secrets. */
export function base32Encode(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32 (case, spaces and padding ignored). Throws on other characters. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new RangeError('Not a base32 string');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * The `otpauth://totp/…` URI an authenticator app reads from a QR code
 * (Google's Key Uri Format). The label is `issuer:account`.
 */
export function otpauthUri(input: {
  issuer: string;
  account: string;
  secret: Uint8Array;
}): string {
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}`;
  const params = new URLSearchParams({
    secret: base32Encode(input.secret),
    issuer: input.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SEC),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
