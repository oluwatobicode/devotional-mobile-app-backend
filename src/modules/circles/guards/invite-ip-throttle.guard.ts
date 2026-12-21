import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { AppRequest } from '../../../common/types/request.types';
import { ipBucket } from '../../../common/utils/ip-bucket';
import { RedisService } from '../../../redis/redis.service';

// invite look-up/accept: 30 an hour per ip on top of per-user; fails open
export const INVITE_IP_LIMIT = { limit: 30, ttlMs: 60 * 60_000 } as const;

// shared with the global limiter and the sign-in lockout
export { ipBucket };

// KEYS[1] counter; ARGV[1] window in ms. Returns [count, ms left in the window].
const COUNT_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { n, ttl }
`;

@Injectable()
export class InviteIpThrottleGuard implements CanActivate {
  private readonly logger = new Logger(InviteIpThrottleGuard.name);

  constructor(private readonly redis: RedisService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<AppRequest>();
    // One count per route: look-up and accept each allow 30 an hour.
    const bucket = context.getHandler().name;
    const ip = ipBucket(req.ip);
    let count: number;
    let msLeft: number;
    try {
      [count, msLeft] = (await this.redis.client.eval(
        COUNT_SCRIPT,
        1,
        `rate:invites:${bucket}:ip:${ip}`,
        INVITE_IP_LIMIT.ttlMs,
      )) as [number, number];
    } catch (err) {
      this.logger.warn(`Invite rate limit not checked (Redis): ${String(err)}`);
      return true;
    }
    if (count <= INVITE_IP_LIMIT.limit) return true;
    http
      .getResponse<Response>()
      .setHeader('Retry-After', Math.max(1, Math.ceil(msLeft / 1000)));
    throw new AppException(HttpStatus.TOO_MANY_REQUESTS, ERROR.RATE_LIMITED);
  }
}
