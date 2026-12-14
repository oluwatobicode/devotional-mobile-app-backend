import { Inject, Injectable, Optional } from '@nestjs/common';
import { errors, jwtVerify, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.validation';
import type { AuthContext } from '../../common/types/request.types';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  ACCESS_TOKEN_TTL_SEC,
} from './auth.constants';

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
  ): Promise<{ accessToken: string; expiresIn: number }> {
    const iat = Math.floor(now.getTime() / 1000);
    const accessToken = await new SignJWT({ sid: auth.sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(auth.userId)
      .setJti(randomUUID())
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setAudience(ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt(iat)
      .setExpirationTime(iat + ACCESS_TOKEN_TTL_SEC)
      .sign(this.key);
    return { accessToken, expiresIn: ACCESS_TOKEN_TTL_SEC };
  }

  async verify(token: string, now: Date = new Date()): Promise<AuthContext> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: ACCESS_TOKEN_ISSUER,
        audience: ACCESS_TOKEN_AUDIENCE,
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
