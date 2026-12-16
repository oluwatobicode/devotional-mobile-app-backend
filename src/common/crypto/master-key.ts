import { env } from '../../config/env.validation';
import {
  Bytes,
  DecryptionError,
  KEY_LENGTH,
  open,
  seal,
  versionOf,
} from './aes-gcm';

// master keys that wrap user data keys; version byte picks the key
export interface MasterKeyring {
  // The version new keys are wrapped with.
  readonly current: number;
  readonly keys: ReadonlyMap<number, Uint8Array>;
}

export function createKeyring(
  keys: Record<number, Uint8Array>,
  current: number,
): MasterKeyring {
  const map = new Map<number, Uint8Array>();
  for (const [version, key] of Object.entries(keys)) {
    if (key.length !== KEY_LENGTH) {
      throw new RangeError(
        `master key v${version} must be ${KEY_LENGTH} bytes`,
      );
    }
    map.set(Number(version), key);
  }
  if (!map.has(current)) {
    throw new RangeError(`no master key for current version ${current}`);
  }
  return { current, keys: map };
}

let fromEnv: MasterKeyring | undefined;

// The keyring built from the environment (read once).
export function envKeyring(): MasterKeyring {
  fromEnv ??= createKeyring(
    { 1: Buffer.from(env.ENCRYPTION_MASTER_KEY, 'base64') },
    1,
  );
  return fromEnv;
}

// wrap a data key with the current master key; unwrap needs the same aad
export function wrapKey(
  dek: Uint8Array,
  aad: string,
  keyring: MasterKeyring = envKeyring(),
): Bytes {
  if (dek.length !== KEY_LENGTH) {
    throw new RangeError(`data key must be ${KEY_LENGTH} bytes`);
  }
  const master = keyring.keys.get(keyring.current)!;
  return seal(master, keyring.current, dek, aad);
}

// Decrypts a wrapped data key with the master key its version names.
export function unwrapKey(
  wrapped: Uint8Array,
  aad: string,
  keyring: MasterKeyring = envKeyring(),
): Buffer {
  const master = keyring.keys.get(versionOf(wrapped));
  if (!master) throw new DecryptionError('unknown master key version');
  const dek = open(master, wrapped, aad);
  if (dek.length !== KEY_LENGTH) throw new DecryptionError();
  return dek;
}
