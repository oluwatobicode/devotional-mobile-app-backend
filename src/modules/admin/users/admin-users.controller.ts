import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../common/types/request.types';
import type { AdminPage } from '../../../types/admin-content.types';
import type {
  AdminStaffRoleResult,
  AdminSignOutAllResult,
  AdminSuspensionResult,
  AdminUserDetail,
  AdminUserListItem,
} from '../../../types/admin-users.types';
import { Audit, AuditView } from '../audit/audit.decorators';
import { Staff } from '../guards/staff.decorator';
import {
  adminUserListSchema,
  optionalReasonSchema,
  reasonSchema,
  staffRoleSchema,
  type AdminUserListQuery,
  type OptionalReasonInput,
  type ReasonInput,
  type StaffRoleInput,
} from './admin-users.dto';
import { AdminUsersService, USER_AUDIT } from './admin-users.service';

/**
 * Staff panel: users (block 5.4). Roles (SUPER_ADMIN always passes):
 *
 * | Route                               | Roles                       |
 * | ----------------------------------- | --------------------------- |
 * | `GET /users`, `GET /users/:id`      | SUPPORT, MODERATOR          |
 * | `POST /users/:id/sign-out-all`      | SUPPORT, MODERATOR          |
 * | `POST /users/:id/suspend`, `unsuspend` | MODERATOR                |
 * | `DELETE /users/:id`                 | MODERATOR                   |
 * | `PATCH /users/:id/staff-role`       | super admins only           |
 *
 * Acting on a staff member's account (sign out, suspend, delete) needs a super admin;
 * nobody suspends, deletes or changes the role of themselves (`staff-rules.ts`).
 */
@ApiTags('admin: users')
@ApiNotFoundResponse({ description: 'USER_NOT_FOUND' })
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  @Staff('SUPPORT', 'MODERATOR')
  @ApiOperation({
    summary:
      'Search users by part of an email or name (any case) or a whole id; `suspended`, `staff` filters; newest first, cursor pages',
  })
  list(
    @Query(new ZodValidationPipe(adminUserListSchema))
    query: AdminUserListQuery,
  ): Promise<AdminPage<AdminUserListItem>> {
    return this.users.list(query);
  }

  @Get(':id')
  @Staff('SUPPORT', 'MODERATOR')
  @AuditView('user')
  @ApiOperation({
    summary:
      'One user: account, sign-in methods, suspension, staff role, engagement, counts, circles. Never private text or secrets. Audited (`user.view`).',
  })
  detail(@Param('id') id: string): Promise<AdminUserDetail> {
    return this.users.detail(id);
  }

  @Post(':id/sign-out-all')
  @Staff('SUPPORT', 'MODERATOR')
  @HttpCode(HttpStatus.OK)
  @Audit(USER_AUDIT.signOutAll, { type: 'user' })
  @ApiOperation({ summary: 'End every session of the user (app and staff)' })
  @ApiForbiddenResponse({
    description: 'STAFF_ROLE_REQUIRED: a staff account needs a super admin',
  })
  signOutAll(
    @Param('id') id: string,
    @Req() req: AppRequest,
  ): Promise<AdminSignOutAllResult> {
    return this.users.signOutAll(req, id);
  }

  @Post(':id/suspend')
  @Staff('MODERATOR')
  @HttpCode(HttpStatus.OK)
  // The row (with the reason) is written in the transaction; the interceptor skips it.
  @Audit(USER_AUDIT.suspend, { type: 'user' })
  @ApiOperation({
    summary:
      'Suspend: no sign-in (email, Google, Apple, staff) or refresh (`403 ACCOUNT_SUSPENDED`), every session ended. The reason is kept in the audit log only.',
  })
  @ApiForbiddenResponse({
    description:
      'STAFF_SELF_ACTION (yourself); STAFF_ROLE_REQUIRED (a staff account needs a super admin)',
  })
  @ApiConflictResponse({ description: 'LAST_SUPER_ADMIN' })
  suspend(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reasonSchema)) body: ReasonInput,
    @Req() req: AppRequest,
  ): Promise<AdminSuspensionResult> {
    return this.users.suspend(req, id, body);
  }

  @Post(':id/unsuspend')
  @Staff('MODERATOR')
  @HttpCode(HttpStatus.OK)
  @Audit(USER_AUDIT.unsuspend, { type: 'user' })
  @ApiOperation({ summary: 'Lift a suspension; they can sign in again' })
  unsuspend(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(optionalReasonSchema))
    body: OptionalReasonInput,
    @Req() req: AppRequest,
  ): Promise<AdminSuspensionResult> {
    return this.users.unsuspend(req, id, body);
  }

  @Delete(':id')
  @Staff('MODERATOR')
  @HttpCode(HttpStatus.NO_CONTENT)
  // Written in the deletion's transaction.
  @Audit(USER_AUDIT.delete, { type: 'user' })
  @ApiOperation({
    summary:
      'Delete the account exactly as `DELETE /v1/me` does (Apple revoked, circles handed over, everything removed, sessions ended, the account-deleted email). Body `{ reason }`.',
  })
  @ApiNoContentResponse({ description: 'Deleted' })
  @ApiForbiddenResponse({
    description:
      'STAFF_SELF_ACTION (yourself); STAFF_ROLE_REQUIRED (a staff account needs a super admin)',
  })
  @ApiConflictResponse({ description: 'LAST_SUPER_ADMIN' })
  delete(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(reasonSchema)) body: ReasonInput,
    @Req() req: AppRequest,
  ): Promise<void> {
    return this.users.delete(req, id, body);
  }

  @Patch(':id/staff-role')
  @Staff() // super admins only
  @Audit(USER_AUDIT.staffRole, { type: 'user' })
  @ApiOperation({
    summary:
      'Give, change or remove (`null`) a staff role. Super admins only; not your own; never the last active super admin.',
  })
  @ApiForbiddenResponse({ description: 'STAFF_SELF_ACTION' })
  @ApiConflictResponse({ description: 'LAST_SUPER_ADMIN' })
  setStaffRole(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(staffRoleSchema)) body: StaffRoleInput,
    @Req() req: AppRequest,
  ): Promise<AdminStaffRoleResult> {
    return this.users.setStaffRole(req, id, body);
  }
}
