import type { InboxItem } from '../../generated/prisma/client';
import type {
  InboxAvatar,
  InboxIcon,
  InboxItemView,
} from '../../types/inbox.types';

/**
 * An `InboxItem` row in the app's shape (`InboxItemView`): optional fields left out when
 * empty, `createdAt` as ISO, `read` from `readAt`. Used by GET /me/inbox and sync pull.
 */
export function inboxItemView(
  row: Pick<
    InboxItem,
    | 'id'
    | 'title'
    | 'body'
    | 'href'
    | 'icon'
    | 'avatar'
    | 'kind'
    | 'createdAt'
    | 'readAt'
  >,
): InboxItemView {
  const avatar = row.avatar as InboxAvatar | null;
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    href: row.href,
    ...(row.icon && { icon: row.icon as InboxIcon }),
    ...(avatar && { avatar: { letter: avatar.letter, color: avatar.color } }),
    ...(row.kind === 'invite' && { kind: 'invite' as const }),
    createdAt: row.createdAt.toISOString(),
    read: row.readAt !== null,
  };
}
