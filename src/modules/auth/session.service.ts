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
  /**
   * `admin` for a staff panel session (block 5.2); absent for the app's.
   * Staff sessions share the store and the `user-sessions` set with app
   * sessions, so sign out everywhere, a password reset or change, and
   * account deletion end them too.
   */
  kind?: 'admin';
  /** ISO times. */
  createdAt: string;
  lastSeenAt: string;
  /** Staff sessions only: the fixed end (12 hours after sign-in). */
  expiresAt?: string;
}

/** A staff panel session: fixed lifetime, never slid. */
export interface AdminSessionOptions {
  kind: 'admin';
  ttlSec: number;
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
    admin?: AdminSessionOptions,
  ): Promise<{ sessionId: string; session: SessionRecord }> {
    const sessionId = randomUUID();
    const session: SessionRecord = {
      userId,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      ...pickDevice(device),
    };
    if (admin) {
      session.kind = 'admin';
      session.expiresAt = new Date(
        now.getTime() + admin.ttlSec * 1000,
      ).toISOString();
    }
    await this.client
      .multi()
      .set(
        REDIS_KEYS.session(sessionId),
        JSON.stringify(session),
        'EX',
        admin?.ttlSec ?? SESSION_TTL_SEC,
      )
      .sadd(REDIS_KEYS.userSessions(userId), sessionId)
      // Always the app's 30 days (the longest), so a staff sign-in never
      // shortens the set that still lists the user's app sessions.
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
   * Staff sessions are never extended: they end 12 hours after sign-in.
   */
  async touch(
    sessionId: string,
    session: SessionRecord,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (session.kind === 'admin') return false;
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

  /**
   * Suspension (block 5.4): ends every session of the user, app and staff,
   * like `revokeAll`, and remembers each ended session as suspended (→ the
   * user id, for as long as its refresh token could live), so a refresh on
   * one answers `403 ACCOUNT_SUSPENDED` rather than `401 SESSION_EXPIRED`.
   * Returns how many sessions were ended.
   */
  async revokeAllForSuspension(userId: string): Promise<number> {
    const key = REDIS_KEYS.userSessions(userId);
    const ids = await this.client.smembers(key);
    if (!ids.length) return 0;
    const tx = this.client
      .multi()
      .del(...ids.map((id) => REDIS_KEYS.session(id)))
      .srem(key, ...ids);
    for (const id of ids) {
      tx.set(REDIS_KEYS.sessionSuspended(id), userId, 'EX', SESSION_TTL_SEC);
    }
    await tx.exec();
    return ids.length;
  }

  /** The user whose suspension ended this session, or null (block 5.4). */
  async suspendedSessionUser(sessionId: string): Promise<string | null> {
    return this.client.get(REDIS_KEYS.sessionSuspended(sessionId));
  }

  /** Live sessions of the user by kind (staff panel counts; block 5.4). */
  async countByKind(userId: string): Promise<{ app: number; admin: number }> {
    const ids = await this.client.smembers(REDIS_KEYS.userSessions(userId));
    const counts = { app: 0, admin: 0 };
    if (!ids.length) return counts;
    const raws = await this.client.mget(
      ...ids.map((id) => REDIS_KEYS.session(id)),
    );
    for (const raw of raws) {
      if (!raw) continue;
      try {
        const record = JSON.parse(raw) as SessionRecord;
        if (record.kind === 'admin') counts.admin += 1;
        else counts.app += 1;
      } catch {
        // A record that can't be read counts as no session.
      }
    }
    return counts;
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
