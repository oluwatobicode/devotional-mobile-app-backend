import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ERROR } from '../constants/messages.config';
import { AppException } from '../errors/app.exception';
import {
  Bytes,
  DecryptionError,
  DETACHED_KEY_AAD,
  generateDataKey,
  LEGACY_DEK_AAD,
  userDekAad,
} from './aes-gcm';
import { envKeyring, unwrapKey, wrapKey } from './master-key';
import type { MasterKeyring } from './master-key';
import { UserKey } from './user-key';

/** How long an unwrapped key stays in memory after it's loaded. */
export const USER_KEY_TTL_MS = 5 * 60 * 1000;
/** Most keys held at once; the least recently used is dropped first. */
export const USER_KEY_CACHE_SIZE = 5000;

/** Keyring used by CryptoService; tests can override the provider. */
export const MASTER_KEYRING = Symbol('MASTER_KEYRING');

/**
 * A value sealed with its own one-off key (`sealDetached`). Both parts are
 * base64, so it can sit in a JSON job; neither is readable without the
 * master key.
 */
export interface DetachedSealed {
  /** The one-off key, wrapped with the master key. */
  key: string;
  /** The value, encrypted with the one-off key. */
  value: string;
}

interface CachedKey {
  key: UserKey;
  expiresAt: number;
}

/**
 * Per-user encryption (docs/backend.md section 7).
 *
 * Unwrapped keys live only in this process's memory: never in Redis, logs or
 * responses. Call `forget(userId)` when an account is deleted.
 */
@Injectable()
export class CryptoService {
  private readonly logger = new Logger(CryptoService.name);
  private readonly cache = new Map<string, CachedKey>();
  private readonly loading = new Map<string, Promise<UserKey>>();
  private readonly keyring: MasterKeyring;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(MASTER_KEYRING) keyring?: MasterKeyring,
  ) {
    this.keyring = keyring ?? envKeyring();
  }

  /**
   * A new data key for sign-up: store `wrapped` in `User.dekWrapped` of the
   * row with id `userId` (the wrapping is bound to it, so the id must be
   * chosen before the row is created). `dek` is the plain key; don't keep it
   * longer than you need it.
   */
  createUserKey(userId: string): { dek: Buffer; wrapped: Bytes } {
    const dek = generateDataKey();
    return { dek, wrapped: wrapKey(dek, userDekAad(userId), this.keyring) };
  }

  /**
   * The user's data key, from memory or unwrapped from `User.dekWrapped`.
   * Pass `db` when calling inside a transaction, so loading the key reads on
   * that transaction's connection instead of waiting for a second one.
   */
  async forUser(
    userId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<UserKey> {
    const cached = this.cache.get(userId);
    if (cached && cached.expiresAt > Date.now()) {
      // Move to the end: the Map's first entry is the least recently used.
      this.cache.delete(userId);
      this.cache.set(userId, cached);
      return cached.key;
    }
    if (cached) this.cache.delete(userId);

    const pending = this.loading.get(userId);
    if (pending) return pending;

    const load = this.load(userId, db).then(
      (key) => {
        // Skip caching if `forget` ran while this was loading.
        if (this.loading.get(userId) === load) {
          this.loading.delete(userId);
          this.remember(userId, key);
        }
        return key;
      },
      (err: unknown) => {
        if (this.loading.get(userId) === load) this.loading.delete(userId);
        throw err;
      },
    );
    this.loading.set(userId, load);
    return load;
  }

  /** Drops the user's key from memory (account deletion, key change). */
  forget(userId: string): void {
    this.cache.delete(userId);
    this.loading.delete(userId);
  }

  async encryptFor(
    userId: string,
    plaintext: string,
    context?: string,
  ): Promise<Bytes> {
    return (await this.forUser(userId)).encrypt(plaintext, context);
  }

  async decryptFor(
    userId: string,
    data: Uint8Array,
    context?: string,
  ): Promise<string> {
    return (await this.forUser(userId)).decrypt(data, context);
  }

  /**
   * Seals a value that must outlive its user's data key for a short while
   * (e.g. the Apple refresh token a retry job revokes after the account is
   * deleted). A fresh key encrypts it and travels with it, wrapped with the
   * master key, so a queue in Redis only ever holds ciphertext.
   */
  sealDetached(plaintext: string, context: string): DetachedSealed {
    const dek = generateDataKey();
    try {
      return {
        key: Buffer.from(wrapKey(dek, DETACHED_KEY_AAD, this.keyring)).toString(
          'base64',
        ),
        value: Buffer.from(
          new UserKey(dek).encrypt(plaintext, context),
        ).toString('base64'),
      };
    } finally {
      dek.fill(0);
    }
  }

  /** Opens a `sealDetached` value. Throws DecryptionError if it was changed. */
  openDetached(sealed: DetachedSealed, context: string): string {
    const dek = unwrapKey(
      Buffer.from(sealed.key, 'base64'),
      DETACHED_KEY_AAD,
      this.keyring,
    );
    try {
      return new UserKey(dek).decrypt(
        Buffer.from(sealed.value, 'base64'),
        context,
      );
    } finally {
      dek.fill(0);
    }
  }

  private async load(
    userId: string,
    db: Prisma.TransactionClient,
  ): Promise<UserKey> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { dekWrapped: true },
    });
    if (!user) {
      throw new AppException(HttpStatus.UNAUTHORIZED, ERROR.ACCOUNT_NOT_FOUND);
    }
    try {
      return new UserKey(
        unwrapKey(user.dekWrapped, userDekAad(userId), this.keyring),
      );
    } catch (err) {
      if (!(err instanceof DecryptionError)) throw err;
      // Maybe a key wrapped before keys were bound to their user (dev data).
      const dek = this.unwrapLegacy(user.dekWrapped);
      if (!dek) throw err;
      await this.rewrap(userId, user.dekWrapped, dek);
      return new UserKey(dek);
    }
  }

  /**
   * Unwraps a key with the old AAD (`lamba:dek:v1`, not bound to a user), or
   * null. Remove once no database holds such keys (none in production).
   */
  private unwrapLegacy(wrapped: Uint8Array): Buffer | null {
    try {
      return unwrapKey(wrapped, LEGACY_DEK_AAD, this.keyring);
    } catch {
      return null;
    }
  }

  /** Rewraps a legacy key for its user. Best effort: it's read either way. */
  private async rewrap(
    userId: string,
    old: Uint8Array,
    dek: Buffer,
  ): Promise<void> {
    try {
      // Only if the row still holds the key just read.
      await this.prisma.user.updateMany({
        where: { id: userId, dekWrapped: { equals: Uint8Array.from(old) } },
        data: {
          dekWrapped: Uint8Array.from(
            wrapKey(dek, userDekAad(userId), this.keyring),
          ),
        },
      });
    } catch (err) {
      this.logger.warn(
        `Data key of user ${userId} not rewrapped: ${err instanceof Error ? err.name : 'unknown error'}`,
      );
    }
  }

  private remember(userId: string, key: UserKey): void {
    this.cache.set(userId, { key, expiresAt: Date.now() + USER_KEY_TTL_MS });
    while (this.cache.size > USER_KEY_CACHE_SIZE) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
  }
}
