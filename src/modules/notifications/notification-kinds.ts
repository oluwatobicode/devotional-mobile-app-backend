import type { InboxAvatar, InboxIcon } from '../../types/inbox.types';

/**
 * Every notification the server makes (docs/backend.md §9, block 4.3). Texts follow the app:
 * the demo items in `lamb-app/src/data/notifications.json`, the push table in
 * `lamb-app/docs/backend.md` ("Events the server sends") and `BADGES` in
 * `lamb-app/src/stores/milestones.ts`.
 *
 * Each kind says:
 * - its text, link, icon / avatar (built from `params` the caller passes to `notify`);
 * - whether it makes an inbox item, a push, or both;
 * - which switches the push respects, checked by the worker at send time: the global one in
 *   `Preferences` and, for circle kinds, the member's own `CircleMember.notify*`;
 * - an optional batch (key + window): the first one waits for the window, later ones with the
 *   same key update the same waiting push and inbox item.
 *
 * Private text (prayer requests, testimonies) is never put in a notification: it would be
 * stored unencrypted in the inbox and travel through Expo, Apple and Google.
 */

/** The app's Android channels (`CHANNELS` in `lamb-app/src/lib/notifications.ts`). */
export type PushChannel = 'circles' | 'reminders';

/** `Preferences` switches a push can respect. */
export type GlobalSwitch =
  'notifyCircles' | 'notifyDailyReminder' | 'notifyAnnouncements';
/** `CircleMember` switches (the app's circle `notify: { finishes, nudges, evening }`). */
export type CircleSwitch = 'notifyFinishes' | 'notifyNudges' | 'notifyEvening';

/** Someone did something: their first name and user id (for the avatar colour). */
export interface Actor {
  id: string;
  name: string;
}

export interface NotificationParams {
  /** A streak milestone the user claimed (pushed as a `milestone` change). Inbox only. */
  milestone: { days: 7 | 30 | 100 };
  /** "Bisi nudged you" (4.7). */
  nudge: {
    circleId: string;
    circleName: string;
    from: Actor;
    /** Day of the circle's challenge, on the nudged member's calendar; left out with no challenge. */
    day?: number;
    /** The challenge's daily minutes (prayer challenges). */
    minutes?: number;
    /** A reading challenge (counts the Bible track). */
    reading?: boolean;
  };
  /**
   * "Tobi stood in the gap for you" (4.7). Sent when the cover is made, which is the covered
   * member's today (a cover is only for their today), so the text says "today".
   */
  gapCover: { circleId: string; from: Actor };
  /** "Pastor Seun invited you" (4.5): addressed to you, so it is always sent. */
  invite: {
    from: Actor;
    circleName: string;
    members: number;
    challengeTitle: string;
  };
  /** "Bisi asked for prayer" (4.8). The request's text is never included. */
  requestNew: { circleId: string; circleName: string; from: Actor };
  /** "Mummy prayed for your request", batched per request for 15 minutes (4.8). */
  requestPrayed: {
    circleId: string;
    circleName: string;
    requestId: string;
    from: Actor;
  };
  /** An answered prayer shared to the testimony wall (4.8). The testimony text is never included. */
  answered: { circleId: string; circleName: string; from: Actor };
  /** "New sermon: …" (sermon sync). */
  newSermon: { sermonId: string; title: string; preacher: string };
  /**
   * The owner deleted a circle (4.4 / 4.5): sent to every other member before the rows go.
   * No `circleId` on the push: the circle no longer exists when it is sent.
   */
  circleDeleted: { circleName: string; from: Actor };
  /** Someone joined with an invite code (4.5). To the owner only. */
  memberJoined: { circleId: string; circleName: string; from: Actor };
  /** An owner or admin removed you (4.5). Inbox only: it explains why the circle is gone. */
  memberRemoved: { circleName: string };
  /**
   * You are the circle's owner now: the owner left or deleted their account (4.5), or the
   * Lamba team handed it to you (`byStaff`, 5.4).
   */
  circleOwner: { circleId: string; circleName: string; byStaff?: boolean };
  /**
   * The Lamba team handed your circle to another member (5.4, Phase 5 review): to the old
   * owner, who stays in it as a plain member. Never the reason staff gave.
   */
  circleOwnerChanged: {
    circleId: string;
    circleName: string;
    newOwnerName: string;
  };
  /**
   * The Lamba team closed a circle (5.4): to every member still in it. The reason staff
   * gave is never included. No `circleId`: a closed circle is gone for everyone.
   */
  circleClosed: { circleName: string };
  /** "3 of 5 done, your turn" at 11 pm local (4.9). Push only. */
  circleEvening: {
    circleId: string;
    circleName: string;
    /** Counted members done or covered today (the board's `doneCount`). */
    done: number;
    /** Counted members (the board's `countedCount`). */
    total: number;
    /** The recipient's local day (`YYYY-MM-DD`): one evening push per member, circle and day. */
    day: string;
  };
  /**
   * A message from the Lamba team (staff campaign, 5.6): the staff-written title and body,
   * and an allow-listed app path. The campaign sender passes `only` to `notify` for a
   * push-only or inbox-only campaign.
   */
  campaign: {
    campaignId: string;
    title: string;
    body: string;
    href: string;
  };
}

export type NotificationKind = keyof NotificationParams;

/** The text and link of one notification, as the inbox and the push show it. */
export interface NotificationContent {
  title: string;
  body: string;
  href: string;
  icon?: InboxIcon;
  avatar?: InboxAvatar;
  kind?: 'invite';
}

export interface BatchRule<P> {
  /** Notifications with the same key, to the same person, merge while the first one waits. */
  key(params: P): string;
  /** How long the first one waits for others. */
  windowMs: number;
}

export interface KindDefinition<P> {
  /** Makes an inbox item (shown in the app's inbox, synced as `inboxItem`). */
  inbox: boolean;
  /** Makes a push (a `PushOutbox` row). */
  push: boolean;
  channel: PushChannel;
  /** Global switch the push respects; `null` = always sent (it is addressed to you). */
  globalSwitch: GlobalSwitch | null;
  /** The member's switch in that circle; `null` = none. */
  circleSwitch: CircleSwitch | null;
  /** The circle the push is about: the recipient must still be a member when it is sent. */
  circleId(params: P): string | null;
  batch?: BatchRule<P>;
  /**
   * The text. `actors` is everyone merged into a batch, first one first (one entry without a
   * batch), so a batched text can say "Mummy and 2 others".
   */
  content(params: P, actors: Actor[]): NotificationContent;
}

/** The app's avatar colours (`AVATAR_STYLES` in `lamb-app/src/lib/circles.ts`). */
export const AVATAR_COLORS = [
  'bg-brand-green-fill',
  'bg-accent-coral',
  'bg-accent-teal',
  'bg-track-bible',
  'bg-accent-rose',
  'bg-track-sermon',
  'bg-track-prayer',
] as const;

/** A person's letter and a colour that stays the same for them everywhere. */
export function avatarOf(actor: Actor): InboxAvatar {
  let hash = 0;
  for (const ch of actor.id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = actor.name.trim().charAt(0).toUpperCase() || '?';
  return { letter, color: AVATAR_COLORS[hash % AVATAR_COLORS.length] };
}

/** "Mummy", "Mummy and 1 other", "Mummy and 2 others". */
export function namesWithOthers(actors: Actor[]): string {
  const first = actors[0]?.name ?? 'Someone';
  const others = actors.length - 1;
  if (others <= 0) return first;
  return `${first} and ${others} ${others === 1 ? 'other' : 'others'}`;
}

/** The app's milestone badges (`BADGES` in `lamb-app/src/stores/milestones.ts`), word for word. */
export const MILESTONE_BADGES: Record<
  NotificationParams['milestone']['days'],
  { title: string; body: string }
> = {
  7: {
    title: 'New badge: 7-day streak',
    body: 'A whole week with God. Lamb is throwing a party.',
  },
  30: {
    title: 'New badge: 30-day streak',
    body: '30 days in a row. That is a habit now.',
  },
  100: {
    title: 'New badge: 100 days',
    body: '100 days with God. Every one of them was grace.',
  },
};

/** How long the first "prayed for your request" waits for more (backend.md §9, "Batching"). */
export const PRAYED_BATCH_WINDOW_MS = 15 * 60_000;

const circleHref = (circleId: string) => `/circles/${circleId}`;

/** `PushOutbox.batchKey` of a campaign's push to one person: one waiting push per campaign. */
export const campaignBatchKey = (campaignId: string) =>
  `campaign:${campaignId}`;

/** `PushOutbox.batchKey` of a member's evening summary for one circle on their local day (4.9). */
export const eveningBatchKey = (circleId: string, day: string) =>
  `evening:${circleId}:${day}`;

export const NOTIFICATION_KINDS: {
  [K in NotificationKind]: KindDefinition<NotificationParams[K]>;
} = {
  milestone: {
    inbox: true,
    push: false,
    channel: 'reminders',
    globalSwitch: null,
    circleSwitch: null,
    circleId: () => null,
    content: ({ days }) => ({
      ...MILESTONE_BADGES[days],
      icon: 'badge',
      href: '/settings/badges',
    }),
  },
  nudge: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: 'notifyNudges',
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: `${p.from.name} nudged you`,
      body: `${p.day !== undefined ? `${p.circleName} · Day ${p.day}` : p.circleName}. ${
        p.reading
          ? 'Today’s reading is waiting.'
          : p.minutes !== undefined
            ? `Your ${p.minutes} minutes are waiting.`
            : 'Your prayer time is waiting.'
      }`,
      avatar: avatarOf(p.from),
      href: circleHref(p.circleId),
    }),
  },
  gapCover: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: 'notifyNudges', // the app's switch is "Nudges and stand in the gap"
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: `${p.from.name} stood in the gap for you`,
      body: `${p.from.name} prayed for you today. Your shared streak is safe.`,
      avatar: avatarOf(p.from),
      href: circleHref(p.circleId),
    }),
  },
  invite: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: null,
    circleSwitch: null,
    circleId: () => null,
    content: (p) => ({
      title: `${p.from.name} invited you`,
      body: `Join "${p.circleName}" · ${p.members} ${p.members === 1 ? 'member' : 'members'} · ${p.challengeTitle}`,
      avatar: avatarOf(p.from),
      kind: 'invite',
      href: '/circles/join',
    }),
  },
  requestNew: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: null,
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: `${p.from.name} asked for prayer`,
      body: `${p.circleName} · Pray with them today.`,
      avatar: avatarOf(p.from),
      href: circleHref(p.circleId),
    }),
  },
  requestPrayed: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: null,
    circleId: (p) => p.circleId,
    batch: {
      key: (p) => `prayed:${p.requestId}`,
      windowMs: PRAYED_BATCH_WINDOW_MS,
    },
    content: (p, actors) => ({
      title: `${namesWithOthers(actors)} prayed for your request`,
      body: `${p.circleName} · Your circle is carrying it with you.`,
      avatar: avatarOf(actors[0] ?? p.from),
      href: circleHref(p.circleId),
    }),
  },
  answered: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: null,
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: 'God answered!',
      body: `${p.from.name} shared an answered prayer in ${p.circleName}.`,
      icon: 'answered',
      href: `${circleHref(p.circleId)}/testimonies`,
    }),
  },
  newSermon: {
    inbox: true,
    push: true,
    channel: 'reminders',
    // The app has no "New sermons" switch yet; its table says "Daily reminder".
    globalSwitch: 'notifyDailyReminder',
    circleSwitch: null,
    circleId: () => null,
    content: (p) => ({
      title: `New sermon: ${p.title}`,
      body: `${p.preacher} · Watch it today or save it for later.`,
      icon: 'sermon',
      href: `/sermons/${p.sermonId}`,
    }),
  },
  circleDeleted: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    // The member rows go with the circle, so no circle switch can be read at send time.
    circleSwitch: null,
    circleId: () => null,
    content: (p) => ({
      title: `${p.circleName} was closed`,
      body: `${p.from.name} closed this circle. Your own streak and history are safe.`,
      avatar: avatarOf(p.from),
      href: '/circles',
    }),
  },
  memberJoined: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: null,
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: `${p.from.name} joined ${p.circleName}`,
      body: 'Say hello and pray together today.',
      avatar: avatarOf(p.from),
      href: circleHref(p.circleId),
    }),
  },
  memberRemoved: {
    inbox: true,
    push: false,
    channel: 'circles',
    globalSwitch: null,
    circleSwitch: null,
    circleId: () => null,
    content: (p) => ({
      title: `You’re no longer in ${p.circleName}`,
      body: 'You can join again if someone sends you a new code.',
      href: '/circles',
    }),
  },
  circleOwner: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: null,
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: `You now look after ${p.circleName}`,
      body: p.byStaff
        ? 'The Lamba team made you the owner. You can invite people and change the challenge.'
        : 'The owner left, so the circle is yours now. You can invite people and change the challenge.',
      href: circleHref(p.circleId),
    }),
  },
  circleOwnerChanged: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: null,
    circleId: (p) => p.circleId,
    content: (p) => ({
      title: `${p.circleName} has a new owner`,
      body: `The Lamba team made ${p.newOwnerName} the owner. You're still in the circle.`,
      href: circleHref(p.circleId),
    }),
  },
  circleClosed: {
    inbox: true,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    // The circle is closed when it is sent, so no circle switch can apply.
    circleSwitch: null,
    circleId: () => null,
    content: (p) => ({
      title: `${p.circleName} was closed`,
      body: 'The Lamba team closed this circle. Your own streak and history are safe.',
      href: '/circles',
    }),
  },
  circleEvening: {
    inbox: false,
    push: true,
    channel: 'circles',
    globalSwitch: 'notifyCircles',
    circleSwitch: 'notifyEvening',
    circleId: (p) => p.circleId,
    // No waiting (window 0): the key marks the row as this member's evening push for this
    // circle and day, so a second one while it is still PENDING updates it instead of adding
    // another (the job's own Redis claim is what stops repeats after it is sent).
    batch: {
      key: (p) => eveningBatchKey(p.circleId, p.day),
      windowMs: 0,
    },
    content: (p) => ({
      title: `${p.done} of ${p.total} done, your turn`,
      body: `${p.circleName} · There’s still time before midnight.`,
      href: circleHref(p.circleId),
    }),
  },
  campaign: {
    inbox: true,
    push: true,
    // The app has no "news" Android channel yet; `reminders` exists on every phone.
    channel: 'reminders',
    globalSwitch: 'notifyAnnouncements',
    circleSwitch: null,
    circleId: () => null,
    // No waiting (window 0): the key makes a second notify for the same campaign and person,
    // while the first push is still PENDING, merge into it instead of adding a push (the
    // recipient row's unique (campaign, user) is the main guard).
    batch: { key: (p) => campaignBatchKey(p.campaignId), windowMs: 0 },
    content: (p) => ({ title: p.title, body: p.body, href: p.href }),
  },
};

export const NOTIFICATION_KIND_NAMES = Object.keys(
  NOTIFICATION_KINDS,
) as NotificationKind[];

export function isNotificationKind(value: string): value is NotificationKind {
  return Object.hasOwn(NOTIFICATION_KINDS, value);
}

/** The actor in `params`, if the kind has one (batches collect them). */
export function actorOf(params: object): Actor | null {
  const from = (params as { from?: Actor }).from;
  return from && typeof from.id === 'string' ? from : null;
}
