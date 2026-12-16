import { Injectable } from '@nestjs/common';
import { RedisService } from '../../redis/redis.service';
import { countAttempt } from '../auth/attempt-limit';
import {
  CHANGE_PASSWORD_LOCK_SEC,
  CHANGE_PASSWORD_MAX_FAILURES,
  REDIS_KEYS,
} from '../auth/auth.constants';
import { lockedException } from '../auth/sign-in-lockout.service';

// 5 wrong passwords per user (change password + delete) pause both 15 min
@Injectable()
export class ChangePasswordLockoutService {
  constructor(private readonly redis: RedisService) {}

  // count the try before checking the password, so parallel tries can't slip past
  async beginAttempt(userId: string): Promise<void> {
    const secondsLeft = await countAttempt(
      this.redis.client,
      REDIS_KEYS.changePasswordFails(userId),
      CHANGE_PASSWORD_MAX_FAILURES,
      CHANGE_PASSWORD_LOCK_SEC,
    );
    if (secondsLeft > 0) throw lockedException(secondsLeft);
  }

  // The right password was given: forget earlier failures.
  async clear(userId: string): Promise<void> {
    await this.redis.client.del(REDIS_KEYS.changePasswordFails(userId));
  }
}
