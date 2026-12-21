import { Controller, Get, HttpStatus } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ERROR } from '../../common/constants/messages.config';
import { AllowDuringMaintenance } from '../../common/decorators/allow-during-maintenance.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AppException } from '../../common/errors/app.exception';
import { withTimeout } from '../../common/utils/timeout';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

type Check = 'ok' | 'down';
interface Checks {
  db: Check;
  redis: Check;
}

// Each check slower than this counts as down, so outages answer 503 quickly.
export const HEALTH_CHECK_TIMEOUT_MS = 1_000;
// one real check per process at most this often; callers in between share it
export const HEALTH_CACHE_MS = 5_000;
// per ip: an uptime monitor checks once every 30-60 s
export const HEALTH_RATE_LIMIT = {
  default: { limit: 60, ttl: 60_000 },
} as const;

@ApiTags('health')
@Controller('health')
export class HealthController {
  private cached?: { checks: Promise<Checks>; at: number };

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  @Public()
  @Throttle(HEALTH_RATE_LIMIT)
  @AllowDuringMaintenance()
  @ApiOperation({
    summary:
      'Checks Postgres and Redis (the result is shared for 5 s). Used by uptime checks.',
  })
  async check(): Promise<{ status: 'ok'; db: Check; redis: Check }> {
    const { db, redis } = await this.checks();
    if (db === 'down' || redis === 'down') {
      throw new AppException(HttpStatus.SERVICE_UNAVAILABLE, {
        code: ERROR.UNHEALTHY.code,
        message: `${ERROR.UNHEALTHY.message} (db: ${db}, redis: ${redis})`,
      });
    }
    return { status: 'ok', db, redis };
  }

  // the last check if it is under HEALTH_CACHE_MS old, else a new one
  private checks(): Promise<Checks> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < HEALTH_CACHE_MS) {
      return this.cached.checks;
    }
    const checks = this.run();
    this.cached = { checks, at: now };
    return checks;
  }

  private async run(): Promise<Checks> {
    const [db, redis] = await Promise.all([
      withTimeout(
        this.prisma.$queryRaw`SELECT 1`,
        HEALTH_CHECK_TIMEOUT_MS,
      ).then(
        () => 'ok' as const,
        () => 'down' as const,
      ),
      withTimeout(this.redis.ping(), HEALTH_CHECK_TIMEOUT_MS).then(
        (ok) => (ok ? ('ok' as const) : ('down' as const)),
        () => 'down' as const,
      ),
    ]);
    return { db, redis };
  }
}
