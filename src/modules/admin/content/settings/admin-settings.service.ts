import { Injectable } from '@nestjs/common';
import type { AppRequest } from '../../../../common/types/request.types';
import type { Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import type { AdminAppStatus } from '../../../../types/admin-content.types';
import { AppStatusService } from '../../../app-status/app-status.service';
import {
  APP_STATUS_SETTING_KEY,
  appStatusSettingSchema,
  FALLBACK_APP_STATUS,
  type AppStatusSetting,
} from '../../../app-status/dto/app-status.dto';
import { AuditService } from '../../audit/audit.service';

@Injectable()
export class AdminSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly appStatusCache: AppStatusService,
  ) {}

  /** The stored value (the fallback when there is no row or it is unreadable). */
  async appStatusRow(): Promise<AdminAppStatus> {
    const row = await this.prisma.appSetting.findUnique({
      where: { key: APP_STATUS_SETTING_KEY },
    });
    const parsed = appStatusSettingSchema.safeParse(row?.value);
    return {
      value: parsed.success ? parsed.data : { ...FALLBACK_APP_STATUS },
      updatedAt: row?.updatedAt.toISOString() ?? null,
      updatedById: row?.updatedById ?? null,
    };
  }

  appStatus(): Promise<AdminAppStatus> {
    return this.appStatusRow();
  }

  /**
   * Replaces the setting and its audit row in one transaction, then drops the cached copies
   * (this instance and Redis), so `GET /v1/app-status` shows it at once here and within the
   * 30-second memory cache on other instances.
   */
  async setAppStatus(
    value: AppStatusSetting,
    req: AppRequest,
  ): Promise<AdminAppStatus> {
    const before = await this.appStatusRow();
    const updatedById = req.staff?.userId ?? null;
    const json = value as unknown as Prisma.InputJsonValue;
    await this.prisma.$transaction(async (tx) => {
      await tx.appSetting.upsert({
        where: { key: APP_STATUS_SETTING_KEY },
        create: { key: APP_STATUS_SETTING_KEY, value: json, updatedById },
        update: { value: json, updatedById },
      });
      await this.audit.recordForRequest(
        req,
        {
          action: 'app-status.update',
          targetType: 'setting',
          targetId: APP_STATUS_SETTING_KEY,
          meta: {
            maintenance: {
              from: before.value.maintenance,
              to: value.maintenance,
            },
            minVersion: { from: before.value.minVersion, to: value.minVersion },
            message: value.message !== null,
          },
        },
        tx,
      );
    });
    await this.appStatusCache.invalidate();
    return this.appStatusRow();
  }
}
