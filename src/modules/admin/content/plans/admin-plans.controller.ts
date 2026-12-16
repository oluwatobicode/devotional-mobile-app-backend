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
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../../common/types/request.types';
import type { AdminPlan } from '../../../../types/admin-content.types';
import { Audit } from '../../audit/audit.decorators';
import { Staff } from '../../guards/staff.decorator';
import {
  adminPlanCreateSchema,
  adminPlanOrderSchema,
  adminPlanPatchSchema,
  type AdminPlanCreate,
  type AdminPlanOrder,
  type AdminPlanPatch,
} from './admin-plans.dto';
import { AdminPlansService } from './admin-plans.service';

/** Reading plans (block 5.3). Content editors and super admins. */
@ApiTags('admin: content')
@Staff('CONTENT_EDITOR')
@Controller('admin/plans')
export class AdminPlansController {
  constructor(private readonly plans: AdminPlansService) {}

  @Get()
  @ApiOperation({
    summary:
      'Every plan (hidden ones too) in the app’s order, with how many people are on it',
  })
  list(): Promise<AdminPlan[]> {
    return this.plans.list();
  }

  @Put('order')
  @Audit('plan.reorder', { type: 'plan' })
  @ApiOperation({
    summary:
      'Reorder: every plan id, hidden ones included, in the new order. Returns the list.',
  })
  @ApiBadRequestResponse({ description: 'PLAN_ORDER_INVALID' })
  reorder(
    @Body(new ZodValidationPipe(adminPlanOrderSchema)) body: AdminPlanOrder,
    @Req() req: AppRequest,
  ): Promise<AdminPlan[]> {
    return this.plans.reorder(body, req);
  }

  @Get(':id')
  @ApiNotFoundResponse({ description: 'PLAN_NOT_FOUND' })
  get(@Param('id') id: string): Promise<AdminPlan> {
    return this.plans.get(id);
  }

  @Post()
  @Audit('plan.create', { type: 'plan' })
  @ApiOperation({
    summary: 'Create a plan (the app’s shape); it goes to the end of the list',
  })
  @ApiConflictResponse({ description: 'PLAN_EXISTS' })
  create(
    @Body(new ZodValidationPipe(adminPlanCreateSchema)) body: AdminPlanCreate,
    @Req() req: AppRequest,
  ): Promise<AdminPlan> {
    return this.plans.create(body, req);
  }

  @Patch(':id')
  @Audit('plan.update', { type: 'plan' })
  @ApiOperation({
    summary:
      'Edit a plan (title, text, days, …). The seed never overwrites it afterwards. Fewer days while people are on it → 409.',
  })
  @ApiNotFoundResponse({ description: 'PLAN_NOT_FOUND' })
  @ApiConflictResponse({
    description:
      'PLAN_DAYS_IN_USE: fewer days while people are on the plan (lengthening is fine)',
  })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminPlanPatchSchema)) body: AdminPlanPatch,
    @Req() req: AppRequest,
  ): Promise<AdminPlan> {
    return this.plans.update(id, body, req);
  }

  @Post(':id/hide')
  @Audit('plan.hide', { type: 'plan' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Hide a plan from GET /plans. People already on it keep it (GET /plans/mine) and keep syncing progress.',
  })
  @ApiNotFoundResponse({ description: 'PLAN_NOT_FOUND' })
  hide(@Param('id') id: string, @Req() req: AppRequest): Promise<AdminPlan> {
    return this.plans.setHidden(id, true, req);
  }

  @Post(':id/unhide')
  @Audit('plan.unhide', { type: 'plan' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Show a hidden plan again' })
  @ApiNotFoundResponse({ description: 'PLAN_NOT_FOUND' })
  unhide(@Param('id') id: string, @Req() req: AppRequest): Promise<AdminPlan> {
    return this.plans.setHidden(id, false, req);
  }

  @Delete(':id')
  @Audit('plan.delete', { type: 'plan' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Delete a plan nobody has started. A plan with any progress can’t be deleted (hide it).',
  })
  @ApiNotFoundResponse({ description: 'PLAN_NOT_FOUND' })
  @ApiConflictResponse({ description: 'PLAN_HAS_PROGRESS' })
  async remove(@Param('id') id: string, @Req() req: AppRequest): Promise<void> {
    await this.plans.remove(id, req);
  }
}
