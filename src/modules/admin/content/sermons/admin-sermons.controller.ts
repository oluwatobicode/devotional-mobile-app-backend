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
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ZodValidationPipe } from '../../../../common/pipes/zod-validation.pipe';
import type { AppRequest } from '../../../../common/types/request.types';
import type {
  AdminPage,
  AdminSermon,
  AdminSermonSyncRun,
  AdminTodaySermon,
  QueuedJob,
} from '../../../../types/admin-content.types';
import { Audit } from '../../audit/audit.decorators';
import { Staff } from '../../guards/staff.decorator';
import {
  adminSermonListSchema,
  adminSermonPatchSchema,
  adminSyncRunListSchema,
  todaySermonPutSchema,
  type AdminSermonListQuery,
  type AdminSermonPatch,
  type AdminSyncRunListQuery,
  type TodaySermonPut,
} from './admin-sermons.dto';
import { AdminSermonsService } from './admin-sermons.service';

/** Sermons, sync runs and today's sermon (block 5.3). Content editors and super admins. */
@ApiTags('admin: content')
@Staff('CONTENT_EDITOR')
@Controller('admin')
export class AdminSermonsController {
  constructor(private readonly sermons: AdminSermonsService) {}

  @Get('sermons')
  @ApiOperation({
    summary:
      'Every sermon (hidden, removed and non-embeddable included), newest first; search and filters; cursor pages',
  })
  list(
    @Query(new ZodValidationPipe(adminSermonListSchema))
    query: AdminSermonListQuery,
  ): Promise<AdminPage<AdminSermon>> {
    return this.sermons.list(query);
  }

  @Get('sermons/:id')
  @ApiOperation({ summary: 'One sermon' })
  @ApiNotFoundResponse({ description: 'ADMIN_SERMON_NOT_FOUND' })
  get(@Param('id') id: string): Promise<AdminSermon> {
    return this.sermons.get(id);
  }

  @Patch('sermons/:id')
  @Audit('sermon.update', { type: 'sermon' })
  @ApiOperation({
    summary:
      'Edit topic, preacher, series / part, hidden. A field set here is kept by the sync (`sources.* = admin`); `auto` hands fields back to the sync.',
  })
  @ApiNotFoundResponse({ description: 'ADMIN_SERMON_NOT_FOUND' })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminSermonPatchSchema)) body: AdminSermonPatch,
    @Req() req: AppRequest,
  ): Promise<AdminSermon> {
    return this.sermons.update(id, body, req);
  }

  @Get('sermon-sync-runs')
  @ApiOperation({ summary: 'Sermon sync runs, newest first; cursor pages' })
  syncRuns(
    @Query(new ZodValidationPipe(adminSyncRunListSchema))
    query: AdminSyncRunListQuery,
  ): Promise<AdminPage<AdminSermonSyncRun>> {
    return this.sermons.syncRuns(query);
  }

  @Post('sermon-sync-runs')
  @Audit('sermon-sync.run-now')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Run the sermon sync now: adds a run-now job for the worker. `queued: false` when one is already waiting or running.',
  })
  runNow(): Promise<QueuedJob> {
    return this.sermons.runNow();
  }

  @Get('settings/today_sermon')
  @ApiOperation({
    summary:
      "Today's sermon as staff set it (null: the app's daily cycle is used)",
  })
  todaySermon(): Promise<AdminTodaySermon> {
    return this.sermons.todaySermon();
  }

  @Put('settings/today_sermon')
  @Audit('today-sermon.set', { type: 'sermon' })
  @ApiOperation({
    summary:
      "Pick today's sermon, for one local day (`date`) or until cleared. It must be in the app's list.",
  })
  @ApiNotFoundResponse({ description: 'ADMIN_SERMON_NOT_FOUND' })
  @ApiConflictResponse({
    description: 'SERMON_NOT_VISIBLE: hidden, removed or not embeddable',
  })
  setTodaySermon(
    @Body(new ZodValidationPipe(todaySermonPutSchema)) body: TodaySermonPut,
    @Req() req: AppRequest,
  ): Promise<AdminTodaySermon> {
    return this.sermons.setTodaySermon(body, req);
  }

  @Delete('settings/today_sermon')
  @Audit('today-sermon.clear')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: "Clear the pick: back to the app's daily cycle" })
  async clearTodaySermon(@Req() req: AppRequest): Promise<void> {
    await this.sermons.clearTodaySermon(req);
  }
}
