import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../common/types/request.types';
import type { AdminPage } from '../../../types/admin-content.types';
import type {
  AdminCircleCloseResult,
  AdminCircleDetail,
  AdminCircleListItem,
  AdminCircleTransferResult,
  AdminMemberRemovedResult,
} from '../../../types/admin-users.types';
import { Audit, AuditView } from '../audit/audit.decorators';
import { Staff } from '../guards/staff.decorator';
import {
  adminCircleListSchema,
  closeCircleSchema,
  transferCircleSchema,
  type AdminCircleListQuery,
  type CloseCircleInput,
  type TransferCircleInput,
} from './admin-circles.dto';
import { AdminCirclesService, CIRCLE_AUDIT } from './admin-circles.service';

/**
 * Staff panel: circles (block 5.4). Roles (SUPER_ADMIN always passes): reading is
 * SUPPORT and MODERATOR; close, transfer and remove members are MODERATOR. Each write
 * writes its audit row in its own transaction (the interceptor then skips it).
 */
@ApiTags('admin: circles')
@ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND' })
@Controller('admin/circles')
export class AdminCirclesController {
  constructor(private readonly circles: AdminCirclesService) {}

  @Get()
  @Staff('SUPPORT', 'MODERATOR')
  @ApiOperation({
    summary:
      'Search circles by part of the name, a whole id or an invite code; `closed` filter; newest first, cursor pages',
  })
  list(
    @Query(new ZodValidationPipe(adminCircleListSchema))
    query: AdminCircleListQuery,
  ): Promise<AdminPage<AdminCircleListItem>> {
    return this.circles.list(query);
  }

  @Get(':id')
  @Staff('SUPPORT', 'MODERATOR')
  @AuditView('circle')
  @ApiOperation({
    summary:
      'One circle (open or closed): members with roles, challenge, live code, counts. No testimony or request text. Audited (`circle.view`).',
  })
  detail(@Param('id') id: string): Promise<AdminCircleDetail> {
    return this.circles.detail(id);
  }

  @Post(':id/close')
  @Staff('MODERATOR')
  @HttpCode(HttpStatus.OK)
  @Audit(CIRCLE_AUDIT.close, { type: 'circle' })
  @ApiOperation({
    summary:
      'Close the circle for everyone (404 to members from now on, code revoked); every member is told "The Lamba team closed this circle". Body `{ reason }` (staff only).',
  })
  @ApiConflictResponse({ description: 'CIRCLE_CLOSED' })
  close(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(closeCircleSchema)) body: CloseCircleInput,
    @Req() req: AppRequest,
  ): Promise<AdminCircleCloseResult> {
    return this.circles.close(req, id, body);
  }

  @Post(':id/transfer')
  @Staff('MODERATOR')
  @HttpCode(HttpStatus.OK)
  @Audit(CIRCLE_AUDIT.transfer, { type: 'circle' })
  @ApiOperation({
    summary:
      'Make a current member the owner (`{ userId }`); the old owner stays as a plain member; the new owner is told',
  })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND' })
  @ApiConflictResponse({ description: 'CIRCLE_CLOSED' })
  transfer(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(transferCircleSchema))
    body: TransferCircleInput,
    @Req() req: AppRequest,
  ): Promise<AdminCircleTransferResult> {
    return this.circles.transfer(req, id, body);
  }

  @Delete(':id/members/:userId')
  @Staff('MODERATOR')
  @HttpCode(HttpStatus.OK)
  @Audit(CIRCLE_AUDIT.removeMember, { type: 'circle' })
  @ApiOperation({
    summary:
      'Remove a member (the owner too: handed to the oldest admin, then member); the invite code is renewed; they get an inbox line',
  })
  @ApiNotFoundResponse({ description: 'CIRCLE_NOT_FOUND / MEMBER_NOT_FOUND' })
  @ApiConflictResponse({ description: 'CIRCLE_CLOSED' })
  removeMember(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Req() req: AppRequest,
  ): Promise<AdminMemberRemovedResult> {
    return this.circles.removeMember(req, id, userId);
  }
}
