// The app's `NotificationIcon` (`lamb-app/src/stores/inbox.ts`).
export type InboxIcon = 'badge' | 'answered' | 'sermon' | 'streak';

// `{ letter, color }`: a person's initial on one of the app's avatar colours.
export interface InboxAvatar {
  letter: string;
  color: string;
}

// inbox item as the app shows it, with createdAt
export interface InboxItemView {
  // The server's id, `srv-…`: what `inboxItem` sync sends back with `readAt` / `dismissedAt`.
  id: string;
  title: string;
  body: string;
  // In-app path to open on tap.
  href: string;
  icon?: InboxIcon;
  avatar?: InboxAvatar;
  kind?: 'invite';
  createdAt: string;
  read: boolean;
}

// GET /v1/me/inbox → `{ data: InboxPage }`.
export interface InboxPage {
  // Newest first; dismissed items left out.
  items: InboxItemView[];
  // Pass as `cursor` for the next (older) page; `null` on the last page.
  nextCursor: string | null;
}
