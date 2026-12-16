import { Inject, Injectable, Optional } from '@nestjs/common';
import { errors, jwtVerify, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.validation';
import type { AuthContext } from '../../common/types/request.types';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  ACCESS_TOKEN_TTL_SEC,
  ADMIN_SESSION_TTL_SEC,
  ADMIN_TOKEN_AUDIENCE,
} from './auth.constants';

/**
 * Which client a token is for. `app`: the phone (15 minutes, refreshed).
 * `admin`: the staff panel (lives as long as its 12-hour session; no refresh).
 * The kind is the token's audience, and `verify` only accepts the kind it is
 * asked for, so the two can never stand in for each other.
 */
export type TokenKind = 'app' | 'admin';

const TOKEN_KINDS: Record<TokenKind, { audience: string; ttlSec: number }> = {
  app: { audience: ACCESS_TOKEN_AUDIENCE, ttlSec: ACCESS_TOKEN_TTL_SEC },
  admin: { audience: ADMIN_TOKEN_AUDIENCE, ttlSec: ADMIN_SESSION_TTL_SEC },
};

export const ACCESS_TOKEN_SECRET = Symbol('ACCESS_TOKEN_SECRET');

export class AccessTokenError extends Error {
  constructor(readonly reason: 'expired' | 'invalid') {
    super(`Access token ${reason}`);
  }
}

@Injectable()
export class AccessTokenService {
  private readonly key: Uint8Array;

  constructor(@Optional() @Inject(ACCESS_TOKEN_SECRET) secret?: string) {
    this.key = new TextEncoder().encode(secret ?? env.JWT_SECRET);
  }

  async sign(
    auth: AuthContext,
    now: Date = new Date(),
    kind: TokenKind = 'app',
  ): Promise<{ accessToken: string; expiresIn: number }> {
    const { audience, ttlSec } = TOKEN_KINDS[kind];
    const iat = Math.floor(now.getTime() / 1000);
    const accessToken = await new SignJWT({ sid: auth.sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(auth.userId)
      .setJti(randomUUID())
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setAudience(audience)
      .setIssuedAt(iat)
      .setExpirationTime(iat + ttlSec)
      .sign(this.key);
    return { accessToken, expiresIn: ttlSec };
  }

  /** Checks a token of the given kind (default the app's); any other kind is `invalid`. */
  async verify(
    token: string,
    now: Date = new Date(),
    kind: TokenKind = 'app',
  ): Promise<AuthContext> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: ACCESS_TOKEN_ISSUER,
        audience: TOKEN_KINDS[kind].audience,
        requiredClaims: ['sub', 'sid', 'jti', 'exp'],
        currentDate: now,
      });
      const { sub, sid } = payload;
      if (typeof sub !== 'string' || typeof sid !== 'string' || !sub || !sid) {
        throw new AccessTokenError('invalid');
      }
      return { userId: sub, sessionId: sid };
    } catch (err) {
      if (err instanceof AccessTokenError) throw err;
      throw new AccessTokenError(
        err instanceof errors.JWTExpired ? 'expired' : 'invalid',
      );
    }
  }
}
