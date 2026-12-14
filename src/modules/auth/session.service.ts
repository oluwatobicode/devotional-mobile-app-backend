import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { randomToken, sha256 } from '../../common/utils/token';
import { RedisService } from '../../redis/redis.service';
import {
  REDIS_KEYS,
  SESSION_TOUCH_INTERVAL_MS,
  SESSION_TTL_SEC,
} from './auth.constants';

/** The phone a session belongs to. Shown later in "signed-in devices"; never secret. */
export interface SessionDevice {
  userAgent?: string;
  /** `X-App-Platform` header: `ios` | `android`. */
  platform?: string;
  /** `X-App-Version` header, e.g. `2.1.0`. */
  appVersion?: string;
}

/** `session:{sid}` in Redis. No tokens or other secrets. */
export interface SessionRecord extends SessionDevice {
  userId: string;
  /** ISO times. */
  createdAt: string;
  lastSeenAt: string;
}

/** What spending a refresh token found. */
export type SpendResult =
  | { status: 'ok'; sessionId: string }
  /** The token was already spent: someone replayed it. */
  | { status: 'replay'; sessionId: string }
  | { status: 'unknown' };

/**
 * Atomically spends a refresh token: GETDEL the live key and remember it as
 * used, or report a replay of a used one. Running as one script means two
 * refreshes with the same token can never both see it live, and the loser
 * always sees it as used (no window where it's in neither key).
 *
 * KEYS[1] refresh:{hash}, KEYS[2] refresh-used:{hash}; ARGV[1] TTL seconds.
 */
const SPEND_REFRESH_SCRIPT = `
local sid = redis.call('GETDEL', KEYS[1])
if sid then
  redis.call('SET', KEYS[2], sid, 'EX', ARGV[1])
  return {'ok', sid}
end
local used = redis.call('GET', KEYS[2])
if used then return {'replay', used} end
return {'unknown'}
`;

/** True when a session last seen at `lastSeenAt` should have its TTL extended now. */
export function isTouchDue(lastSeenAt: string, now: Date): boolean {
  const last = Date.parse(lastSeenAt);
  return (
    Number.isNaN(last) || now.getTime() - last >= SESSION_TOUCH_INTERVAL_MS
  );
}

/**
 * Redis sessions (docs/backend.md section 6). The session is the source of
 * truth: an access token only works while its session exists, so revoking
 * takes effect on the very next request.
 *
 * Redis errors are not caught here: callers decide (the guard fails closed).
 */
@Injectable()
export class SessionService {
  constructor(private readonly redis: RedisService) {}

  private get client() {
    return this.redis.client;
  }

  async create(
    userId: string,
    device: SessionDevice = {},
    now: Date = new Date(),
  ): Promise<{ sessionId: string; session: SessionRecord }> {
    const sessionId = randomUUID();
    const session: SessionRecord = {
      userId,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      ...pickDevice(device),
    };
    await this.client
      .multi()
      .set(
        REDIS_KEYS.session(sessionId),
        JSON.stringify(session),
        'EX',
        SESSION_TTL_SEC,
      )
      .sadd(REDIS_KEYS.userSessions(userId), sessionId)
      .expire(REDIS_KEYS.userSessions(userId), SESSION_TTL_SEC)
      .exec();
    return { sessionId, session };
  }

  /** The live session, or null when it ended (signed out, revoked, expired). */
  async get(sessionId: string): Promise<SessionRecord | null> {
    const raw = await this.client.get(REDIS_KEYS.session(sessionId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SessionRecord;
    } catch {
      return null;
    }
  }

  /**
   * Slides the 30-day TTL, at most once an hour per session (so a busy
   * session costs one read per request, not a write). Never brings back a
   * session revoked in the meantime (`SET … XX`). Returns whether it wrote.
   */
  async touch(
    sessionId: string,
    session: SessionRecord,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!isTouchDue(session.lastSeenAt, now)) return false;
    const updated: SessionRecord = {
      ...session,
      lastSeenAt: now.toISOString(),
    };
    await this.client
      .multi()
      .set(
        REDIS_KEYS.session(sessionId),
        JSON.stringify(updated),
        'EX',
        SESSION_TTL_SEC,
        'XX',
      )
      .expire(REDIS_KEYS.userSessions(session.userId), SESSION_TTL_SEC)
      .exec();
    return true;
  }

  /** Ends one session (sign out, refresh-token replay). */
  async revoke(sessionId: string): Promise<void> {
    const session = await this.get(sessionId);
    const tx = this.client.multi().del(REDIS_KEYS.session(sessionId));
    if (session) tx.srem(REDIS_KEYS.userSessions(session.userId), sessionId);
    await tx.exec();
  }

  /**
   * Ends every session of a user, except `exceptSessionId` if given (password
   * change keeps the current phone signed in). Returns how many were ended.
   */
  async revokeAll(userId: string, exceptSessionId?: string): Promise<number> {
    const key = REDIS_KEYS.userSessions(userId);
    const ids = (await this.client.smembers(key)).filter(
      (id) => id !== exceptSessionId,
    );
    if (!ids.length) return 0;
    await this.client
      .multi()
      .del(...ids.map((id) => REDIS_KEYS.session(id)))
      .srem(key, ...ids)
      .exec();
    return ids.length;
  }

  /** A new refresh token for the session. Only its SHA-256 is stored. */
  async issueRefreshToken(sessionId: string): Promise<string> {
    const token = randomToken();
    await this.client.set(
      REDIS_KEYS.refresh(sha256(token)),
      sessionId,
      'EX',
      SESSION_TTL_SEC,
    );
    return token;
  }

  /** Spends a refresh token once (see SPEND_REFRESH_SCRIPT). */
  async spendRefreshToken(token: string): Promise<SpendResult> {
    const hash = sha256(token);
    const reply = (await this.client.eval(
      SPEND_REFRESH_SCRIPT,
      2,
      REDIS_KEYS.refresh(hash),
      REDIS_KEYS.refreshUsed(hash),
      SESSION_TTL_SEC,
    )) as [string, string?];
    const [status, sessionId] = reply;
    if ((status === 'ok' || status === 'replay') && sessionId) {
      return { status, sessionId };
    }
    return { status: 'unknown' };
  }
}

/** Device fields, trimmed and bounded: they come from request headers. */
function pickDevice(device: SessionDevice): SessionDevice {
  const clip = (value: string | undefined, max: number) => {
    const v = value?.trim();
    return v ? v.slice(0, max) : undefined;
  };
  const picked: SessionDevice = {};
  const userAgent = clip(device.userAgent, 200);
  const platform = clip(device.platform, 20)?.toLowerCase();
  const appVersion = clip(device.appVersion, 20);
  if (userAgent) picked.userAgent = userAgent;
  if (platform) picked.platform = platform;
  if (appVersion) picked.appVersion = appVersion;
  return picked;
}
