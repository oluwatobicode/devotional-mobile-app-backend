import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import type { AuthContext } from '../../common/types/request.types';
import { Prisma, type Platform } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { SESSION_TTL_SEC } from '../auth/auth.constants';

/**
 * At most this many tokens per user (several phones and tablets). Past it,
 * the least recently seen go: a token not seen for a long time is most
 * likely a phone that was wiped or sold.
 */
export const MAX_PUSH_TOKENS_PER_USER = 10;

/**
 * `push-token:session:{sid}` → the token this session (this phone, signed
 * in) last registered. Lets a new token replace the old one, and sign-out
 * remove it. Same TTL as a session; refreshed on every registration.
 */
export const pushTokenSessionKey = (sessionId: string) =>
  `push-token:session:${sessionId}`;

/**
 * Expo push tokens (docs/backend.md section 9, block 4.2).
 *
 * A **device is a session**: a phone signed in. Each registration remembers
 * the token against the session in Redis, so when the phone sends a new
 * token the old one is removed, and sign-out removes it. Tokens are unique
 * in the table: registering one that belongs to another user (a shared or
 * resold phone) moves it to the caller.
 */
@Injectable()
export class PushTokenService {
  private readonly logger = new Logger(PushTokenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /** POST /me/push-token: add or refresh, replace this phone's old token. */
  async register(
    auth: AuthContext,
    token: string,
    platform: Platform,
    now: Date = new Date(),
  ): Promise<void> {
    await this.upsert(auth.userId, token, platform, now);

    const linkKey = pushTokenSessionKey(auth.sessionId);
    const previous = await this.redis.client
      .set(linkKey, token, 'EX', SESSION_TTL_SEC, 'GET')
      .catch((err: unknown) => {
        // The token is saved; only the "replace the old one" link is lost.
        this.logger.warn(`Could not link the push token: ${String(err)}`);
        return null;
      });
    if (previous && previous !== token) {
      await this.prisma.pushToken.deleteMany({
        where: { token: previous, userId: auth.userId },
      });
    }

    await this.pruneOldest(auth.userId);
  }

  /**
   * DELETE /me/push-token: `token`, or this session's token when left out.
   * Only ever removes the caller's own token; anything else is a no-op, so
   * repeating it is safe.
   */
  async remove(auth: AuthContext, token?: string): Promise<void> {
    const linkKey = pushTokenSessionKey(auth.sessionId);
    let linked: string | null;
    try {
      linked = await this.redis.client.get(linkKey);
    } catch (err) {
      if (token === undefined) {
        this.logger.warn(`Could not read the push token: ${String(err)}`);
        throw new AppException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ERROR.AUTH_UNAVAILABLE,
        );
      }
      linked = null;
    }

    const target = token ?? linked;
    if (!target) return;
    await this.prisma.pushToken.deleteMany({
      where: { token: target, userId: auth.userId },
    });
    if (linked === target) {
      await this.redis.client.del(linkKey).catch(() => undefined);
    }
  }

  /**
   * After sign-out: removes the token this session registered. Never fails
   * the sign-out (the app also sends DELETE /me/push-token first).
   */
  async removeForSession(auth: AuthContext): Promise<void> {
    try {
      await this.remove(auth);
    } catch (err) {
      this.logger.warn(
        `Could not remove the push token at sign-out: ${String(err)}`,
      );
    }
  }

  /** Upsert by token; a race on the unique token is retried once. */
  private async upsert(
    userId: string,
    token: string,
    platform: Platform,
    now: Date,
  ): Promise<void> {
    const write = () =>
      this.prisma.pushToken.upsert({
        where: { token },
        create: { userId, token, platform, lastSeenAt: now },
        update: { userId, platform, lastSeenAt: now },
      });
    try {
      await write();
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        await write();
        return;
      }
      throw err;
    }
  }

  private async pruneOldest(userId: string): Promise<void> {
    const extra = await this.prisma.pushToken.findMany({
      where: { userId },
      orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
      skip: MAX_PUSH_TOKENS_PER_USER,
      select: { id: true },
    });
    if (extra.length) {
      await this.prisma.pushToken.deleteMany({
        where: { id: { in: extra.map((t) => t.id) } },
      });
    }
  }
}
