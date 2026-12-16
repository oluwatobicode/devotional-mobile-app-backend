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
import type { AdminChallenge } from '../../../../types/admin-content.types';
import { Audit } from '../../audit/audit.decorators';
import { Staff } from '../../guards/staff.decorator';
import {
  adminChallengeCreateSchema,
  adminChallengeFeatureSchema,
  adminChallengePatchSchema,
  type AdminChallengeCreate,
  type AdminChallengeFeature,
  type AdminChallengePatch,
} from './admin-challenges.dto';
import { AdminChallengesService } from './admin-challenges.service';

/** Challenges (block 5.3). Content editors and super admins. */
@ApiTags('admin: content')
@Staff('CONTENT_EDITOR')
@Controller('admin/challenges')
export class AdminChallengesController {
  constructor(private readonly challenges: AdminChallengesService) {}

  @Get()
  @ApiOperation({
    summary:
      'Every challenge in the app’s order, with its track, featured dates and circle count',
  })
  list(): Promise<AdminChallenge[]> {
    return this.challenges.list();
  }

  @Get(':id')
  @ApiNotFoundResponse({ description: 'CHALLENGE_NOT_FOUND' })
  get(@Param('id') id: string): Promise<AdminChallenge> {
    return this.challenges.get(id);
  }

  @Post()
  @Audit('challenge.create', { type: 'challenge' })
  @ApiOperation({
    summary:
      'Create a challenge (the app’s shape); it goes to the end of the list',
  })
  @ApiConflictResponse({ description: 'CHALLENGE_EXISTS' })
  create(
    @Body(new ZodValidationPipe(adminChallengeCreateSchema))
    body: AdminChallengeCreate,
    @Req() req: AppRequest,
  ): Promise<AdminChallenge> {
    return this.challenges.create(body, req);
  }

  @Patch(':id')
  @Audit('challenge.update', { type: 'challenge' })
  @ApiOperation({
    summary:
      'Edit a challenge. The seed never overwrites it afterwards. `kind` can’t change while circles use it.',
  })
  @ApiNotFoundResponse({ description: 'CHALLENGE_NOT_FOUND' })
  @ApiConflictResponse({ description: 'CHALLENGE_IN_USE' })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminChallengePatchSchema))
    body: AdminChallengePatch,
    @Req() req: AppRequest,
  ): Promise<AdminChallenge> {
    return this.challenges.update(id, body, req);
  }

  @Post(':id/feature')
  @Audit('challenge.feature', { type: 'challenge' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Feature a challenge ("This week") between two local days, inclusive. Stored for the panel; the app doesn’t show featured challenges yet.',
  })
  @ApiNotFoundResponse({ description: 'CHALLENGE_NOT_FOUND' })
  feature(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(adminChallengeFeatureSchema))
    body: AdminChallengeFeature,
    @Req() req: AppRequest,
  ): Promise<AdminChallenge> {
    return this.challenges.feature(id, body, req);
  }

  @Delete(':id/feature')
  @Audit('challenge.unfeature', { type: 'challenge' })
  @ApiOperation({ summary: 'Stop featuring a challenge' })
  @ApiNotFoundResponse({ description: 'CHALLENGE_NOT_FOUND' })
  unfeature(
    @Param('id') id: string,
    @Req() req: AppRequest,
  ): Promise<AdminChallenge> {
    return this.challenges.feature(id, null, req);
  }
}
