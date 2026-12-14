import { Module } from '@nestjs/common';
import { AppStatusController } from './app-status.controller';
import { AppStatusService } from './app-status.service';

/**
 * GET /v1/app-status. MaintenanceGuard (./maintenance.guard) is registered globally in AppModule,
 * where the order of the global guards is set.
 */
@Module({
  controllers: [AppStatusController],
  providers: [AppStatusService],
  exports: [AppStatusService],
})
export class AppStatusModule {}
