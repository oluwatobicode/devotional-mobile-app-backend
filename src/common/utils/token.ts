import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// A random, URL-safe token (refresh tokens, email links). 32 bytes → 43 chars.
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

// SHA-256 as lowercase hex: how tokens are stored.
export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

// constant-time compare; hashed first so length doesn't leak
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
