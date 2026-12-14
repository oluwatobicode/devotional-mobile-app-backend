import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { sha256 } from '../../common/utils/token';
import { REDIS_KEY_PREFIX, RedisService } from '../../redis/redis.service';
import { countAttempt } from './attempt-limit';
import {
  REDIS_KEYS,
  SIGN_IN_LOCK_SEC,
  SIGN_IN_MAX_FAILURES,
} from './auth.constants';

/**
 * Sign-in lockout: 5 failed sign-ins for the same email from the same IP
 * pause sign-in for that pair for 15 minutes (`429 TOO_MANY_ATTEMPTS`).
 * Keyed by email + IP so a stranger can't lock someone out from elsewhere.
 * The email is hashed in the key: no addresses in Redis key names.
 */
@Injectable()
export class SignInLockoutService {
  constructor(private readonly redis: RedisService) {}

  private key(email: string, ip: string): string {
    return REDIS_KEYS.signInFails(sha256(email), ip);
  }

  /**
   * Counts this sign-in try and throws 429 while the pair is locked. Called
   * before the password is checked, so parallel tries can't slip past the
   * limit; a successful sign-in clears the count (`clear`). Failures are
   * counted over 15 minutes from the first; the 5th restarts the 15 minutes,
   * so the pause is always a full 15 minutes.
   */
  async beginAttempt(email: string, ip: string): Promise<void> {
    const secondsLeft = await countAttempt(
      this.redis.client,
      this.key(email, ip),
      SIGN_IN_MAX_FAILURES,
      SIGN_IN_LOCK_SEC,
    );
    if (secondsLeft > 0) throw lockedException(secondsLeft);
  }

  /** A successful sign-in forgets earlier failures. */
  async clear(email: string, ip: string): Promise<void> {
    await this.redis.client.del(this.key(email, ip));
  }

  /** A password reset forgets the email's failures from every IP. */
  async clearForEmail(email: string): Promise<void> {
    // SCAN ignores the client's keyPrefix: match and strip it by hand.
    const match = `${REDIS_KEY_PREFIX}${REDIS_KEYS.signInFails(sha256(email), '*')}`;
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.client.scan(
        cursor,
        'MATCH',
        match,
        'COUNT',
        500,
      );
      cursor = next;
      if (keys.length) {
        await this.redis.client.del(
          ...keys.map((key) => key.slice(REDIS_KEY_PREFIX.length)),
        );
      }
    } while (cursor !== '0');
  }
}

/** 429 TOO_MANY_ATTEMPTS saying how long to wait. Also used by change password (2.6). */
export function lockedException(secondsLeft: number): AppException {
  const minutes = Math.max(1, Math.ceil(secondsLeft / 60));
  return new AppException(HttpStatus.TOO_MANY_REQUESTS, {
    code: ERROR.TOO_MANY_ATTEMPTS.code,
    message: `Too many tries. Please wait ${minutes} ${
      minutes === 1 ? 'minute' : 'minutes'
    } and try again, or reset your password.`,
  });
}
