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

// staff panel api, /v1/admin/*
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
