import { Injectable } from '@nestjs/common';
import { RedisService } from '../../redis/redis.service';
import { countAttempt } from '../auth/attempt-limit';
import {
  CHANGE_PASSWORD_LOCK_SEC,
  CHANGE_PASSWORD_MAX_FAILURES,
  REDIS_KEYS,
} from '../auth/auth.constants';
import { lockedException } from '../auth/sign-in-lockout.service';

/**
 * Change password and delete account: 5 wrong current passwords for a user
 * (one counter for both, so each doesn't get its own 5 guesses) pause both
 * for 15 minutes (`429 TOO_MANY_ATTEMPTS`), so a borrowed or stolen session
 * can't be used to guess the password. Keyed by user, not IP: the caller is
 * already signed in, and only their own sessions can trip it. Separate from
 * the sign-in lockout, so it never stops the user signing in.
 */
@Injectable()
export class ChangePasswordLockoutService {
  constructor(private readonly redis: RedisService) {}

  /**
   * Counts this password try and throws 429 while the user is paused.
   * Called before the password is checked, so parallel tries can't slip
   * past the limit; the caller clears the count once the password proved
   * right (`clear`). Counted over 15 minutes; the 5th try restarts them.
   */
  async beginAttempt(userId: string): Promise<void> {
    const secondsLeft = await countAttempt(
      this.redis.client,
      REDIS_KEYS.changePasswordFails(userId),
      CHANGE_PASSWORD_MAX_FAILURES,
      CHANGE_PASSWORD_LOCK_SEC,
    );
    if (secondsLeft > 0) throw lockedException(secondsLeft);
  }

  /** The right password was given: forget earlier failures. */
  async clear(userId: string): Promise<void> {
    await this.redis.client.del(REDIS_KEYS.changePasswordFails(userId));
  }
}
