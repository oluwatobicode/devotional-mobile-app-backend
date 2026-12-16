import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import type { AuthContext } from '../../common/types/request.types';
import { Prisma, type Platform } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { SESSION_TTL_SEC } from '../auth/auth.constants';

// max tokens per user; least recently seen go first
export const MAX_PUSH_TOKENS_PER_USER = 10;

// redis: session → token it last registered
export const pushTokenSessionKey = (sessionId: string) =>
  `push-token:session:${sessionId}`;

// push tokens: a device is a session; a token from another user moves to caller
@Injectable()
export class PushTokenService {
  private readonly logger = new Logger(PushTokenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  // POST /me/push-token: add or refresh, replace this phone's old token.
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

  // remove caller's token (or this session's); never touches others'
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

  // after sign-out: remove this session's token; never fails sign-out
  async removeForSession(auth: AuthContext): Promise<void> {
    try {
      await this.remove(auth);
    } catch (err) {
      this.logger.warn(
        `Could not remove the push token at sign-out: ${String(err)}`,
      );
    }
  }

  // Upsert by token; a race on the unique token is retried once.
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
