export const ERROR = {
  VALIDATION_FAILED: {
    code: 'VALIDATION_FAILED',
    message: 'Some details are missing or not quite right.',
  },
  BAD_REQUEST: {
    code: 'BAD_REQUEST',
    message: 'Something about that request wasn’t right.',
  },
  UNAUTHORIZED: {
    code: 'UNAUTHORIZED',
    message: 'Please sign in again.',
  },
  FORBIDDEN: {
    code: 'FORBIDDEN',
    message: 'You don’t have access to that.',
  },
  NOT_FOUND: {
    code: 'NOT_FOUND',
    message: 'We couldn’t find that.',
  },
  CONFLICT: {
    code: 'CONFLICT',
    message: 'That has already been done.',
  },
  PAYLOAD_TOO_LARGE: {
    code: 'PAYLOAD_TOO_LARGE',
    message: 'That’s too much to send at once.',
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    message: 'Too many tries. Please wait a moment and try again.',
  },
  UNHEALTHY: {
    code: 'UNHEALTHY',
    message: 'The service isn’t ready yet.',
  },
  MAINTENANCE: {
    code: 'MAINTENANCE',
    message: 'Lamb is getting a trim. We’ll be back shortly.',
  },
  SERMON_NOT_FOUND: {
    code: 'SERMON_NOT_FOUND',
    message: 'There’s no sermon to show yet. Please check back soon.',
  },
  ACCOUNT_NOT_FOUND: {
    code: 'ACCOUNT_NOT_FOUND',
    message: 'We couldn’t find your account. Please sign in again.',
  },
  WEAK_PASSWORD: {
    code: 'WEAK_PASSWORD',
    message: 'Please choose a stronger password.',
  },
  EMAIL_IN_USE: {
    code: 'EMAIL_IN_USE',
    message: 'Email already in use',
  },
  WRONG_CREDENTIALS: {
    code: 'WRONG_CREDENTIALS',
    message: 'Wrong email or password',
  },
  WRONG_PASSWORD: {
    code: 'WRONG_PASSWORD',
    message: "That isn't your current password",
  },
  SAME_PASSWORD: {
    code: 'SAME_PASSWORD',
    message: 'Pick a password you haven’t used here',
  },
  NO_PASSWORD: {
    code: 'NO_PASSWORD',
    message:
      'You sign in with Google or Apple, so there’s no Lamba password to change.',
  },
  TOO_MANY_ATTEMPTS: {
    code: 'TOO_MANY_ATTEMPTS',
    message: 'Too many tries. Please wait a few minutes and try again.',
  },
  SESSION_EXPIRED: {
    code: 'SESSION_EXPIRED',
    message: 'Your session has ended. Please sign in again.',
  },
  AUTH_UNAVAILABLE: {
    code: 'AUTH_UNAVAILABLE',
    message:
      'We can’t reach your account right now. Please try again in a moment.',
  },
  LINK_INVALID: {
    code: 'LINK_INVALID',
    message: 'This link has expired or was already used. Ask for a new one.',
  },

  ACCOUNT_EXISTS: {
    code: 'ACCOUNT_EXISTS',
    message:
      'This email already has a Lamba account. Please sign in with your email and password, or reset your password if you’ve forgotten it.',
  },
  SIGN_IN_METHOD_UNAVAILABLE: {
    code: 'SIGN_IN_METHOD_UNAVAILABLE',
    message:
      'Signing in with Google isn’t available right now. Please use your email and password.',
  },
  SOCIAL_SIGN_IN_FAILED: {
    code: 'SOCIAL_SIGN_IN_FAILED',
    message: 'We couldn’t confirm your Google sign-in. Please try again.',
  },
  SOCIAL_EMAIL_MISSING: {
    code: 'SOCIAL_EMAIL_MISSING',
    message:
      'Google didn’t share your email address with us. Please allow it and try again, or sign up with your email.',
  },
  SOCIAL_EMAIL_UNVERIFIED: {
    code: 'SOCIAL_EMAIL_UNVERIFIED',
    message:
      'Google hasn’t confirmed your email address yet. Please confirm it with Google and try again, or sign up with your email.',
  },
  CONFIRM_WITH_PASSWORD: {
    code: 'CONFIRM_WITH_PASSWORD',
    message: 'Please enter your password to delete your account.',
  },
  CURRENT_PASSWORD_REQUIRED: {
    code: 'CURRENT_PASSWORD_REQUIRED',
    message: 'Please enter your current password to change your email.',
  },
  CONFIRM_WITH_PROVIDER: {
    code: 'CONFIRM_WITH_PROVIDER',
    message:
      'You sign in with Google or Apple, so please confirm by signing in with it again.',
  },
  PROVIDER_NOT_LINKED: {
    code: 'PROVIDER_NOT_LINKED',
    message:
      'Your account doesn’t use Google. Please confirm with the way you sign in.',
  },
  REAUTH_FAILED: {
    code: 'REAUTH_FAILED',
    message:
      'We couldn’t confirm it’s you. Please sign in with the Google account you use for Lamba.',
  },
  DATE_IN_FUTURE: {
    code: 'DATE_IN_FUTURE',
    message:
      'That day hasn’t happened yet. Please check the date on your phone.',
  },
  DATE_TOO_OLD: {
    code: 'DATE_TOO_OLD',
    message: 'That day is too far back to change now.',
  },
  GRACE_DAY_LIMIT: {
    code: 'GRACE_DAY_LIMIT',
    message: 'You’ve already used both grace days for that month.',
  },
  UNKNOWN_CHANGE_TYPE: {
    code: 'UNKNOWN_CHANGE_TYPE',
    message:
      'This version of Lamba sent something we can’t save yet. Please update the app.',
  },
  ID_TAKEN: {
    code: 'ID_TAKEN',
    message: 'That item couldn’t be saved. Please try again.',
  },
  UNKNOWN_SERMON: {
    code: 'UNKNOWN_SERMON',
    message: 'We couldn’t find that sermon.',
  },
  UNKNOWN_PLAN: {
    code: 'UNKNOWN_PLAN',
    message: 'We couldn’t find that reading plan.',
  },
  UNKNOWN_INBOX_ITEM: {
    code: 'UNKNOWN_INBOX_ITEM',
    message: 'We couldn’t find that notification.',
  },
  PRAYER_NEEDS_SESSION: {
    code: 'PRAYER_NEEDS_SESSION',
    message: 'Prayer is ticked when you finish a prayer session.',
  },
  IMPORT_ALREADY_DONE: {
    code: 'IMPORT_ALREADY_DONE',
    message:
      'Your history from this phone was already uploaded. New changes will sync as usual.',
  },
  IMPORT_WINDOW_CLOSED: {
    code: 'IMPORT_WINDOW_CLOSED',
    message:
      'Your history from this phone can only be uploaded in your first 30 days. New changes will sync as usual.',
  },
  CLOCK_AHEAD: {
    code: 'CLOCK_AHEAD',
    message:
      'Your phone’s clock is ahead. Please set the time automatically and try again.',
  },
  KEY_UNAVAILABLE: {
    code: 'KEY_UNAVAILABLE',
    message:
      'We couldn’t save that private note right now. It’s still on your phone; we’ll try again.',
  },
  // per-user cap on stored rows of one type (block 6.4)
  SYNC_LIMIT_REACHED: {
    code: 'SYNC_LIMIT_REACHED',
    message:
      'You’ve saved as many of these as Lamba can keep. Delete some old ones to save new ones.',
  },
  // Idempotency-Key (block 4.0)
  IDEMPOTENCY_KEY_INVALID: {
    code: 'IDEMPOTENCY_KEY_INVALID',
    message:
      'That couldn’t be sent safely. Please update the app and try again.',
  },
  REQUEST_IN_PROGRESS: {
    code: 'REQUEST_IN_PROGRESS',
    message: 'We’re still working on that. Please wait a moment.',
  },
  IDEMPOTENCY_KEY_REUSED: {
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: 'That doesn’t match what was sent before. Please try again.',
  },
  // Circles (block 4.4)
  CIRCLE_NOT_FOUND: {
    code: 'CIRCLE_NOT_FOUND',
    message: 'We couldn’t find that circle. You may no longer be in it.',
  },
  CIRCLE_OWNER_ONLY: {
    code: 'CIRCLE_OWNER_ONLY',
    message: 'Only the circle’s owner can do that.',
  },
  CIRCLE_ADMIN_ONLY: {
    code: 'CIRCLE_ADMIN_ONLY',
    message: 'Only the circle’s owner or admins can do that.',
  },
  UNKNOWN_CHALLENGE: {
    code: 'UNKNOWN_CHALLENGE',
    message: 'We couldn’t find that challenge. Please pick another one.',
  },
  CIRCLE_LIMIT_REACHED: {
    code: 'CIRCLE_LIMIT_REACHED',
    message:
      'You’re in as many circles as you can be. Leave one to start or join another.',
  },
  // Invites and members (block 4.5)
  INVITE_INVALID: {
    code: 'INVITE_INVALID',
    message:
      'This code is wrong or has expired. Codes last 7 days. Ask for a fresh one.',
  },
  CIRCLE_FULL: {
    code: 'CIRCLE_FULL',
    message:
      'This circle is full. Ask the owner to make room, or start your own circle.',
  },
  MEMBER_NOT_FOUND: {
    code: 'MEMBER_NOT_FOUND',
    message: 'That person isn’t in this circle any more.',
  },
  CIRCLE_OWNER_PROTECTED: {
    code: 'CIRCLE_OWNER_PROTECTED',
    message:
      'The circle’s owner can’t be removed or made an admin. If they leave, the oldest admin takes over.',
  },
  // Testimonies and requests (block 4.8)
  // an author can't rewrite a testimony that is hidden or reported (block 6.4)
  TESTIMONY_LOCKED: {
    code: 'TESTIMONY_LOCKED',
    message:
      'This testimony is being reviewed, so it can’t be changed right now.',
  },
  TESTIMONY_NOT_FOUND: {
    code: 'TESTIMONY_NOT_FOUND',
    message: 'That testimony isn’t on the wall any more.',
  },
  REQUEST_NOT_FOUND: {
    code: 'REQUEST_NOT_FOUND',
    message: 'That prayer request isn’t on the board any more.',
  },
  REQUEST_AUTHOR_ONLY: {
    code: 'REQUEST_AUTHOR_ONLY',
    message: 'Only the person who asked can mark it answered.',
  },
  REMOVE_NOT_ALLOWED: {
    code: 'REMOVE_NOT_ALLOWED',
    message:
      'Only the person who shared it, or the circle’s owner or admins, can remove it.',
  },
  // Nudges and stand in the gap (block 4.7)
  NOT_FOR_YOURSELF: {
    code: 'NOT_FOR_YOURSELF',
    message: 'You can’t nudge or stand in the gap for yourself.',
  },
  MEMBER_NOT_DOER: {
    code: 'MEMBER_NOT_DOER',
    message:
      'They’re cheering the circle on, not doing the challenge, so there’s nothing to cover.',
  },
  MEMBER_ALREADY_DONE: {
    code: 'MEMBER_ALREADY_DONE',
    message: 'They’re already done today. Praise God!',
  },
  MEMBER_ALREADY_COVERED: {
    code: 'MEMBER_ALREADY_COVERED',
    message: 'Someone has already stood in the gap for them today.',
  },
  NUDGE_ALREADY_SENT: {
    code: 'NUDGE_ALREADY_SENT',
    message: 'You’ve already nudged them today. You can nudge again tomorrow.',
  },
  SESSION_NOT_FOUND: {
    code: 'SESSION_NOT_FOUND',
    message:
      'We haven’t received that prayer time yet. Please try again in a moment.',
  },
  SESSION_NOT_FINISHED: {
    code: 'SESSION_NOT_FINISHED',
    message: 'Finish your prayer time first, then stand in the gap.',
  },
  SESSION_NOT_TODAY: {
    code: 'SESSION_NOT_TODAY',
    message: 'Only a prayer time from today can stand in the gap.',
  },
  SESSION_ALREADY_USED: {
    code: 'SESSION_ALREADY_USED',
    message:
      'That prayer time already stood in the gap for someone. Pray again to cover someone else.',
  },
  GAP_LIMIT_REACHED: {
    code: 'GAP_LIMIT_REACHED',
    message:
      'You’ve stood in the gap as often as this circle allows this week. Thank you for carrying them.',
  },
  //  Staff panel (block 5.2)
  ADMIN_SIGN_IN_EXPIRED: {
    code: 'ADMIN_SIGN_IN_EXPIRED',
    message:
      'That sign-in has expired. Please enter your email and password again.',
  },
  TOTP_INVALID: {
    code: 'TOTP_INVALID',
    message:
      'That code isn’t right. Check your authenticator app and try again.',
  },
  TOTP_REUSED: {
    code: 'TOTP_REUSED',
    message: 'That code has already been used. Wait for the next one.',
  },
  TOTP_SETUP_CODE_INVALID: {
    code: 'TOTP_SETUP_CODE_INVALID',
    message:
      'That setup code isn’t right or has expired. Ask a super admin for a new one.',
  },
  NOT_STAFF: {
    code: 'NOT_STAFF',
    message: 'Your staff access has ended.',
  },
  STAFF_ROLE_REQUIRED: {
    code: 'STAFF_ROLE_REQUIRED',
    message: 'Your staff role can’t do that.',
  },
  //  Staff panel: content (block 5.3)
  ADMIN_SERMON_NOT_FOUND: {
    code: 'ADMIN_SERMON_NOT_FOUND',
    message: 'We couldn’t find that sermon.',
  },
  SERMON_NOT_VISIBLE: {
    code: 'SERMON_NOT_VISIBLE',
    message:
      'That sermon isn’t in the app’s list (hidden, removed from the playlist or not playable), so it can’t be today’s sermon.',
  },
  CHALLENGE_NOT_FOUND: {
    code: 'CHALLENGE_NOT_FOUND',
    message: 'We couldn’t find that challenge.',
  },
  CHALLENGE_EXISTS: {
    code: 'CHALLENGE_EXISTS',
    message: 'A challenge with that id already exists.',
  },
  CHALLENGE_IN_USE: {
    code: 'CHALLENGE_IN_USE',
    message:
      'Circles are doing this challenge, so its kind can’t change. Create a new challenge instead.',
  },
  PLAN_NOT_FOUND: {
    code: 'PLAN_NOT_FOUND',
    message: 'We couldn’t find that reading plan.',
  },
  PLAN_EXISTS: {
    code: 'PLAN_EXISTS',
    message: 'A reading plan with that id already exists.',
  },
  PLAN_HAS_PROGRESS: {
    code: 'PLAN_HAS_PROGRESS',
    message:
      'People have started this plan, so it can’t be deleted. Hide it instead.',
  },
  PLAN_DAYS_IN_USE: {
    code: 'PLAN_DAYS_IN_USE',
    message:
      'People are on this plan, so it can’t get shorter. Add days, or make a new plan.',
  },
  PLAN_ORDER_INVALID: {
    code: 'PLAN_ORDER_INVALID',
    message:
      'The new order must list every reading plan exactly once. Refresh and try again.',
  },
  VERSE_NOT_FOUND: {
    code: 'VERSE_NOT_FOUND',
    message: 'We couldn’t find that verse.',
  },
  VERSE_EXISTS: {
    code: 'VERSE_EXISTS',
    message: 'That verse is already in the library.',
  },
  VERSE_INCOMPLETE: {
    code: 'VERSE_INCOMPLETE',
    message:
      'A verse needs its text, a thought and at least one theme before it can be approved.',
  },
  VERSE_CHANGED: {
    code: 'VERSE_CHANGED',
    message: 'This verse changed since you opened it. Reload and review again.',
  },
  //  Users and circles (block 5.4)
  ACCOUNT_SUSPENDED: {
    code: 'ACCOUNT_SUSPENDED',
    message:
      'Your account has been suspended. Contact support if you think this is a mistake.',
  },
  USER_NOT_FOUND: {
    code: 'USER_NOT_FOUND',
    message: 'We couldn’t find that user.',
  },
  STAFF_SELF_ACTION: {
    code: 'STAFF_SELF_ACTION',
    message: 'You can’t do that to your own account.',
  },
  LAST_SUPER_ADMIN: {
    code: 'LAST_SUPER_ADMIN',
    message: 'There must always be at least one active super admin.',
  },
  CIRCLE_CLOSED: {
    code: 'CIRCLE_CLOSED',
    message: 'That circle has already been closed.',
  },
  //  Reports and moderation (block 5.5)
  CANNOT_REPORT_OWN: {
    code: 'CANNOT_REPORT_OWN',
    message: 'You can’t report yourself or something you shared.',
  },
  REPORT_NOT_FOUND: {
    code: 'REPORT_NOT_FOUND',
    message: 'We couldn’t find that report.',
  },
  REPORT_ACTION_INVALID: {
    code: 'REPORT_ACTION_INVALID',
    message: 'That action doesn’t fit what was reported.',
  },
  REPORT_TARGET_GONE: {
    code: 'REPORT_TARGET_GONE',
    message: 'What was reported no longer exists.',
  },
  REPORT_ALREADY_RESOLVED: {
    code: 'REPORT_ALREADY_RESOLVED',
    message: 'Every report on this has already been handled.',
  },
  //  Staff campaigns (block 5.6)
  CAMPAIGN_NOT_FOUND: {
    code: 'CAMPAIGN_NOT_FOUND',
    message: 'We couldn’t find that message.',
  },
  CAMPAIGN_NOT_EDITABLE: {
    code: 'CAMPAIGN_NOT_EDITABLE',
    message:
      'This message has started sending, finished or been cancelled, so it can’t be changed.',
  },
  CAMPAIGN_FINISHED: {
    code: 'CAMPAIGN_FINISHED',
    message: 'This message has already finished sending or been cancelled.',
  },
  CAMPAIGN_TIME_INVALID: {
    code: 'CAMPAIGN_TIME_INVALID',
    message: 'Pick a time in the future, at most 90 days from now.',
  },
  //  Bible (block 6.1)
  BIBLE_UNAVAILABLE: {
    code: 'BIBLE_UNAVAILABLE',
    message:
      'This translation can’t be loaded right now. Please try again, or read the KJV.',
  },
  TRANSLATION_NOT_FOUND: {
    code: 'TRANSLATION_NOT_FOUND',
    message: 'That Bible translation isn’t available.',
  },
  CHAPTER_NOT_FOUND: {
    code: 'CHAPTER_NOT_FOUND',
    message: 'That chapter isn’t in this translation.',
  },
  //  Word of the day (block 6.3)
  WORD_NOT_AVAILABLE: {
    code: 'WORD_NOT_AVAILABLE',
    message: 'Today’s verse isn’t ready yet. Please check back soon.',
  },
  WORD_DATE_OUT_OF_RANGE: {
    code: 'WORD_DATE_OUT_OF_RANGE',
    message: 'Ask for yesterday’s, today’s or tomorrow’s verse.',
  },
  // pool or lock wait ran out under load: retry after Retry-After (block 6.4)
  SERVER_BUSY: {
    code: 'SERVER_BUSY',
    message: 'Lamba is busy right now. Please try again in a moment.',
  },
  INTERNAL: {
    code: 'INTERNAL',
    message: 'Something went wrong on our side. Please try again.',
  },
} as const;

export type ErrorCode = (typeof ERROR)[keyof typeof ERROR]['code'];
