import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../../common/types/request.types';
import type { AdminAppStatus } from '../../../../types/admin-content.types';
import {
  appStatusSettingSchema,
  type AppStatusSetting,
} from '../../../app-status/dto/app-status.dto';
import { Audit } from '../../audit/audit.decorators';
import { AnyStaff, Staff } from '../../guards/staff.decorator';
import { AdminSettingsService } from './admin-settings.service';

/**
 * App status (block 5.3, feeds `GET /v1/app-status`). Any staff member can read it (the app
 * reads it publicly anyway); only super admins change it (docs/backend.md §19, "Who can use it").
 */
@ApiTags('admin: content')
@Controller('admin/settings/app_status')
export class AdminSettingsController {
  constructor(private readonly settings: AdminSettingsService) {}

  @Get()
  @AnyStaff()
  @ApiOperation({
    summary:
      'The stored app status: minVersion, maintenance, message, status / store links',
  })
  get(): Promise<AdminAppStatus> {
    return this.settings.appStatus();
  }

  @Put()
  @Staff() // super admins only
  @Audit('app-status.update')
  @ApiOperation({
    summary:
      'Replace the app status (the whole value). Shows on GET /v1/app-status at once on this instance, within 30 s on others.',
  })
  update(
    @Body(new ZodValidationPipe(appStatusSettingSchema.strict()))
    body: AppStatusSetting,
    @Req() req: AppRequest,
  ): Promise<AdminAppStatus> {
    return this.settings.setAppStatus(body, req);
  }
}
