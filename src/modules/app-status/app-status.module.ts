import { Module } from '@nestjs/common';
import { AppStatusController } from './app-status.controller';
import { AppStatusService } from './app-status.service';

// app status module; MaintenanceGuard is registered globally in AppModule
@Module({
  controllers: [AppStatusController],
  providers: [AppStatusService],
  exports: [AppStatusService],
})
export class AppStatusModule {}
