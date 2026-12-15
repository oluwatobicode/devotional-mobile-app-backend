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
import { RedisService } from '../../../redis/redis.service';

/**
 * Invite look-up and accept, per IP (docs/backend.md §15): 30 an hour. The global limiter
 * counts signed-in requests per user (10 an hour on these routes, `@Throttle`); this adds
 * the per-IP count, so one person can't spread a code search over many accounts. Codes are
 * short (about 923,000) and a look-up shows the circle's name.
 *
 * Counted per route and IP (IPv6 by /64, `ipBucket`) in Redis, in a fixed window that starts with the
 * first request. Over the limit → `429 RATE_LIMITED` with `Retry-After`. Fails open like
 * the global limiter: if Redis can't be reached the request goes through and a warning
 * is logged.
 */
export const INVITE_IP_LIMIT = { limit: 30, ttlMs: 60 * 60_000 } as const;

/**
 * What the per-IP count is keyed by: an IPv4 address as is (an IPv4-mapped IPv6 one too),
 * an IPv6 address by its /64. One phone or home line usually gets a whole /64, so counting
 * single IPv6 addresses would let one person rotate through billions of them.
 */
export function ipBucket(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.toLowerCase().split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [
        ...left,
        ...Array<string>(8 - left.length - right.length).fill('0'),
        ...right,
      ]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, '') || '0')
    .join(':')}::/64`;
}

/** KEYS[1] counter; ARGV[1] window in ms. Returns [count, ms left in the window]. */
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
