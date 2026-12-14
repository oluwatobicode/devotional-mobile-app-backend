import { inspect } from 'node:util';
import { Bytes, decrypt, encrypt } from './aes-gcm';

/**
 * A user's unwrapped data key. The bytes sit in a private field and the
 * object prints and serializes as `[UserKey]`, so logging it (or a structure
 * containing it) never leaks the key. Never copy the bytes out of here.
 */
export class UserKey {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    this.#key = key;
  }

  encrypt(plaintext: string, context?: string): Bytes {
    return encrypt(this.#key, plaintext, context);
  }

  decrypt(data: Uint8Array, context?: string): string {
    return decrypt(this.#key, data, context);
  }

  toJSON(): string {
    return '[UserKey]';
  }

  toString(): string {
    return '[UserKey]';
  }

  [inspect.custom](): string {
    return '[UserKey]';
  }
}
