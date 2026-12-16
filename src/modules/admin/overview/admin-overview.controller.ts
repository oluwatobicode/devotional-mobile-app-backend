import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AdminOverview } from '../../../types/admin-campaigns.types';
import { AnyStaff } from '../guards/staff.decorator';
import { AdminOverviewService } from './admin-overview.service';

/** The staff dashboard's numbers (block 5.6). Any staff member; not audited (no one's details). */
@ApiTags('admin')
@Controller('admin/overview')
export class AdminOverviewController {
  constructor(private readonly overview: AdminOverviewService) {}

  @Get()
  @AnyStaff()
  @ApiOperation({
    summary:
      'Users, sign-ups, active users (DAU / WAU / MAU), segments, circles, prayer, open reports and a 30-day series. Staff accounts are not counted. Cached 10 minutes.',
  })
  get(): Promise<AdminOverview> {
    return this.overview.get();
  }
}
