import { Controller, Get, Header, Query } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowDuringMaintenance } from '../../common/decorators/allow-during-maintenance.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { PLATFORM, type AppStatusResponse } from '../../types/app-status.types';
import { AppStatusService } from './app-status.service';
import {
  appStatusQuerySchema,
  type AppStatusQuery,
} from './dto/app-status.dto';

@ApiTags('app-status')
@Controller('app-status')
export class AppStatusController {
  constructor(private readonly appStatus: AppStatusService) {}

  /**
   * Not rate limited: the app calls it once per launch, many phones can share
   * one IP (church Wi-Fi, carrier NAT), it is served from memory, and a 429
   * here would hide maintenance from the app.
   */
  @Get()
  @Public()
  @SkipThrottle()
  @AllowDuringMaintenance()
  @Header('Cache-Control', 'public, max-age=60')
  @ApiOperation({
    summary:
      'Whether the app may run: minimum version and maintenance. Called at app start; works during maintenance.',
  })
  @ApiQuery({
    name: 'platform',
    required: false,
    enum: Object.values(PLATFORM),
    description: 'Picks the platform’s store and status page links.',
  })
  @ApiOkResponse({
    description:
      '{ data: { minVersion, maintenance, message, storeUrl?, statusUrl? } }',
  })
  get(
    @Query(new ZodValidationPipe(appStatusQuerySchema)) query: AppStatusQuery,
  ): Promise<AppStatusResponse> {
    return this.appStatus.getStatus(query.platform);
  }
}
