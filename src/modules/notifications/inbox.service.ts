import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { InboxPage } from '../../types/inbox.types';
import { encodeInboxCursor, type InboxQuery } from './dto/inbox.dto';
import { inboxItemView } from './inbox.view';

/** GET /v1/me/inbox (block 4.3): the caller's own items, newest first, dismissed ones left out. */
@Injectable()
export class InboxService {
  constructor(private readonly prisma: PrismaService) {}

  async page(userId: string, query: InboxQuery): Promise<InboxPage> {
    const { cursor, limit } = query;
    const rows = await this.prisma.inboxItem.findMany({
      where: {
        userId,
        dismissedAt: null,
        ...(cursor && {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items: items.map(inboxItemView),
      nextCursor:
        rows.length > limit && last
          ? encodeInboxCursor({ createdAt: last.createdAt, id: last.id })
          : null,
    };
  }
}
