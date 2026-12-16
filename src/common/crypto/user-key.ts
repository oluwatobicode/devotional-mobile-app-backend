import { inspect } from 'node:util';
import { Bytes, decrypt, encrypt } from './aes-gcm';

// unwrapped data key; prints as [UserKey], never copy the bytes out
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
