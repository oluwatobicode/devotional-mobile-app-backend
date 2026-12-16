import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { AuthModule } from '../auth/auth.module';
import { BoardModule } from '../circles/board/board.module';
import { AdminReportsController } from './admin/admin-reports.controller';
import { AdminReportsService } from './admin/admin-reports.service';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

// reports module; reuses staff-action functions to avoid importing other modules
@Module({
  imports: [AdminModule, AuthModule, BoardModule],
  controllers: [ReportsController, AdminReportsController],
  providers: [ReportsService, AdminReportsService],
})
export class ReportsModule {}
