import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { ipBucket } from '../../common/utils/ip-bucket';
import { sha256 } from '../../common/utils/token';
import { REDIS_KEY_PREFIX, RedisService } from '../../redis/redis.service';
import { countAttempt } from './attempt-limit';
import {
  REDIS_KEYS,
  SIGN_IN_EMAIL_MAX_FAILURES,
  SIGN_IN_EMAIL_WINDOW_SEC,
  SIGN_IN_LOCK_SEC,
  SIGN_IN_MAX_FAILURES,
} from './auth.constants';

// lockout: 5 fails per email+ip (ipv6 by /64) pause 15 min, 20 per email from any ip pause 1 h
@Injectable()
export class SignInLockoutService {
  constructor(private readonly redis: RedisService) {}

  private key(email: string, ip: string): string {
    return REDIS_KEYS.signInFails(sha256(email), ipBucket(ip));
  }

  private emailKey(email: string): string {
    return REDIS_KEYS.signInEmailFails(sha256(email));
  }

  // count the try before the password check; throws 429 while locked
  async beginAttempt(email: string, ip: string): Promise<void> {
    const secondsLeft = await countAttempt(
      this.redis.client,
      this.key(email, ip),
      SIGN_IN_MAX_FAILURES,
      SIGN_IN_LOCK_SEC,
    );
    if (secondsLeft > 0) throw lockedException(secondsLeft);
    // counted for any email, known or not, so the answer says nothing about accounts
    const emailSecondsLeft = await countAttempt(
      this.redis.client,
      this.emailKey(email),
      SIGN_IN_EMAIL_MAX_FAILURES,
      SIGN_IN_EMAIL_WINDOW_SEC,
    );
    if (emailSecondsLeft > 0) throw lockedException(emailSecondsLeft);
  }

  // A successful sign-in forgets earlier failures.
  async clear(email: string, ip: string): Promise<void> {
    await this.redis.client.del(this.key(email, ip), this.emailKey(email));
  }

  // A password reset forgets the email's failures from every IP.
  async clearForEmail(email: string): Promise<void> {
    await this.redis.client.del(this.emailKey(email));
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

// 429 TOO_MANY_ATTEMPTS saying how long to wait. Also used by change password (2.6).
export function lockedException(secondsLeft: number): AppException {
  const minutes = Math.max(1, Math.ceil(secondsLeft / 60));
  return new AppException(HttpStatus.TOO_MANY_REQUESTS, {
    code: ERROR.TOO_MANY_ATTEMPTS.code,
    message: `Too many tries. Please wait ${minutes} ${
      minutes === 1 ? 'minute' : 'minutes'
    } and try again, or reset your password.`,
  });
}
