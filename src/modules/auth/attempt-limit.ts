import type Redis from 'ioredis';

// atomically count a try before the password check; returns seconds left or 0
const COUNT_ATTEMPT_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
local max = tonumber(ARGV[1])
if n == 1 or n == max then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
if n <= max then return 0 end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  ttl = tonumber(ARGV[2])
end
return ttl
`;

export async function countAttempt(
  redis: Redis,
  key: string,
  max: number,
  lockSec: number,
): Promise<number> {
  const secondsLeft = await redis.eval(
    COUNT_ATTEMPT_SCRIPT,
    1,
    key,
    max,
    lockSec,
  );
  return Number(secondsLeft) || 0;
}
