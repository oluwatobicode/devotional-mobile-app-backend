import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { AuthModule } from '../auth/auth.module';
import { BoardModule } from '../circles/board/board.module';
import { AdminReportsController } from './admin/admin-reports.controller';
import { AdminReportsService } from './admin/admin-reports.service';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/**
 * Reports and moderation (block 5.5): `POST /v1/reports` from the app, and
 * `/v1/admin/reports` for moderators. Needs AuditService (AdminModule), SessionService
 * (AuthModule, to end a suspended person's sessions) and BoardService (a removal or a
 * close clears the circle's board). Circle and account changes reuse 5.4's plain functions
 * (`circles/staff-actions.ts`, `admin/users/staff-rules.ts`), so neither CirclesModule nor
 * the admin users module is imported.
 */
@Module({
  imports: [AdminModule, AuthModule, BoardModule],
  controllers: [ReportsController, AdminReportsController],
  providers: [ReportsService, AdminReportsService],
})
export class ReportsModule {}
