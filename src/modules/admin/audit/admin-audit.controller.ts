import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type { AdminPage } from '../../../types/admin-content.types';
import type { AdminAuditEntry } from '../../../types/admin.types';
import { Staff } from '../guards/staff.decorator';
import {
  adminAuditListSchema,
  type AdminAuditListQuery,
} from './admin-audit.dto';
import { AdminAuditService } from './admin-audit.service';

// staff panel: the audit log (super admins only)
@ApiTags('admin: audit')
@Controller('admin/audit')
export class AdminAuditController {
  constructor(private readonly audit: AdminAuditService) {}

  @Get()
  @Staff() // super admins only
  @ApiOperation({
    summary:
      'Audit rows newest first, filtered by actor, action, target and time; cursor pages. Not itself audited.',
  })
  list(
    @Query(new ZodValidationPipe(adminAuditListSchema))
    query: AdminAuditListQuery,
  ): Promise<AdminPage<AdminAuditEntry>> {
    return this.audit.list(query);
  }
}
