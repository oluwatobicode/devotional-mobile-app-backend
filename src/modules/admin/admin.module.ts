import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule } from '../auth/auth.module';
import { ADMIN_CLOCK, systemAdminClock } from './admin.clock';
import { AdminAuditController } from './audit/admin-audit.controller';
import { AdminAuditService } from './audit/admin-audit.service';
import { AuditInterceptor } from './audit/audit.interceptor';
import { AuditService } from './audit/audit.service';
import { AdminAuthController } from './auth/admin-auth.controller';
import { AdminAuthService } from './auth/admin-auth.service';

/**
 * The staff panel API, `/v1/admin/*` (docs/backend.md section 19). Block 5.2:
 * staff sign-in with two-factor, `GET /admin/me`, the audit log. AdminGuard
 * (registered globally in AppModule, after SessionGuard) protects every
 * admin route; AuditInterceptor (global, here) writes the audit rows.
 *
 * Later admin blocks add their controllers here (or in modules that import
 * this one for AuditService), mounted under `admin/…` and decorated with
 * `@Staff(…)`.
 */
@Module({
  imports: [AuthModule],
  controllers: [AdminAuthController, AdminAuditController],
  providers: [
    AdminAuthService,
    AdminAuditService,
    AuditService,
    { provide: ADMIN_CLOCK, useValue: systemAdminClock },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
  exports: [AuditService, ADMIN_CLOCK],
})
export class AdminModule {}
