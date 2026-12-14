import type Redis from 'ioredis';

/**
 * Counts one password try and says whether it may go ahead, in one atomic
 * step. Counting *before* the password is checked is what makes the limit
 * hold under concurrency: with "check, then record the failure", a burst of
 * parallel requests all pass the check before any failure is recorded.
 *
 * - The window starts at the first try; the try that reaches `max` restarts
 *   it, so the pause after the limit is always a full `lockSec`.
 * - Returns 0 when the try may go ahead, otherwise the seconds left.
 * - The caller clears the key once the password proved right.
 *
 * KEYS[1] counter; ARGV[1] max tries; ARGV[2] window / pause in seconds.
 */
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
