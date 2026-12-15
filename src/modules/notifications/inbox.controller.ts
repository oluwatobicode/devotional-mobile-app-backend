import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthContext } from '../../common/types/request.types';
import type { InboxPage } from '../../types/inbox.types';
import {
  INBOX_PAGE_DEFAULT,
  INBOX_PAGE_MAX,
  inboxQuerySchema,
  InboxPageResponseDto,
  type InboxQuery,
} from './dto/inbox.dto';
import { InboxService } from './inbox.service';

/**
 * The notifications inbox (block 4.3). Read and dismiss go through sync (`inboxItem`), so
 * every phone agrees; this route is for loading the list (first launch, scrolling back).
 * Default rate limit (120 a minute per user).
 */
@ApiTags('me')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'UNAUTHORIZED / SESSION_EXPIRED' })
@Controller('me/inbox')
export class InboxController {
  constructor(private readonly inbox: InboxService) {}

  @Get()
  @ApiOperation({
    summary:
      'Your inbox, newest first, dismissed items left out, in the app’s InboxItem shape ' +
      '(createdAt instead of minutesAgo). Pass nextCursor back as cursor for older items.',
  })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `1–${INBOX_PAGE_MAX}, default ${INBOX_PAGE_DEFAULT}`,
  })
  @ApiOkResponse({ type: InboxPageResponseDto })
  @ApiBadRequestResponse({ description: 'VALIDATION_FAILED' })
  list(
    @CurrentUser() auth: AuthContext,
    @Query(new ZodValidationPipe(inboxQuerySchema)) query: InboxQuery,
  ): Promise<InboxPage> {
    return this.inbox.page(auth.userId, query);
  }
}
