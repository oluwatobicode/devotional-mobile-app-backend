import { Controller, Get, HttpStatus } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { ERROR } from '../../common/constants/messages.config';
import { AllowDuringMaintenance } from '../../common/decorators/allow-during-maintenance.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AppException } from '../../common/errors/app.exception';
import { withTimeout } from '../../common/utils/timeout';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

type Check = 'ok' | 'down';

/** Each check slower than this counts as down, so outages answer 503 quickly. */
export const HEALTH_CHECK_TIMEOUT_MS = 1_000;

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  @Get()
  @Public()
  @SkipThrottle()
  @AllowDuringMaintenance()
  @ApiOperation({
    summary: 'Checks Postgres and Redis. Used by uptime checks.',
  })
  async check(): Promise<{ status: 'ok'; db: Check; redis: Check }> {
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

    if (db === 'down' || redis === 'down') {
      throw new AppException(HttpStatus.SERVICE_UNAVAILABLE, {
        code: ERROR.UNHEALTHY.code,
        message: `${ERROR.UNHEALTHY.message} (db: ${db}, redis: ${redis})`,
      });
    }
    return { status: 'ok', db, redis };
  }
}
