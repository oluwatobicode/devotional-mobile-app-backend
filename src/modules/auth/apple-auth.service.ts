import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import axios, { type AxiosInstance } from 'axios';
import {
  createRemoteJWKSet,
  importPKCS8,
  jwtVerify,
  SignJWT,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { env } from '../../config/env.validation';

export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
export const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
export const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
export const APPLE_CLIENT_SECRET_TTL_SEC = 5 * 60;
export const APPLE_REFRESH_TOKEN_CONTEXT = 'authIdentity.appleRefreshToken';

const HTTP_TIMEOUT_MS = 10_000;

export interface AppleAuthConfig {
  bundleId?: string;
  teamId?: string;
  keyId?: string;
  privateKey?: string;
}

export const APPLE_AUTH_CONFIG = Symbol('APPLE_AUTH_CONFIG');
export const APPLE_JWKS = Symbol('APPLE_JWKS');
export const APPLE_HTTP = Symbol('APPLE_HTTP');

export function appleConfigFromEnv(): AppleAuthConfig {
  return {
    bundleId: env.APPLE_BUNDLE_ID,
    teamId: env.APPLE_TEAM_ID,
    keyId: env.APPLE_KEY_ID,
    privateKey: env.APPLE_PRIVATE_KEY,
  };
}

/** What we use from a verified Apple identity token. */
export interface AppleProfile {
  sub: string;
  email?: string;
  emailVerified: boolean;
  isPrivateEmail: boolean;
  /** The token's `iat` (seconds since the epoch): how fresh the sign-in is. */
  issuedAt?: number;
}

/** The identity token was not valid for our app. */
export class AppleTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppleTokenError';
  }
}

/** Apple's token or revoke endpoint failed, or the key isn't configured. */
export class AppleApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'AppleApiError';
  }
}

@Injectable()
export class AppleAuthService {
  private readonly logger = new Logger(AppleAuthService.name);
  private readonly config: AppleAuthConfig;
  private readonly keys: JWTVerifyGetKey;
  private readonly http: AxiosInstance;
  private signingKey?: Promise<CryptoKey>;

  constructor(
    @Optional() @Inject(APPLE_AUTH_CONFIG) config?: AppleAuthConfig,
    @Optional() @Inject(APPLE_JWKS) keys?: JWTVerifyGetKey,
    @Optional() @Inject(APPLE_HTTP) http?: AxiosInstance,
  ) {
    this.config = config ?? appleConfigFromEnv();
    this.keys = keys ?? createRemoteJWKSet(new URL(APPLE_KEYS_URL));
    this.http = http ?? axios.create({ timeout: HTTP_TIMEOUT_MS });
  }

  isConfigured(): boolean {
    return Boolean(this.config.bundleId);
  }

  canExchangeCodes(): boolean {
    const { bundleId, teamId, keyId, privateKey } = this.config;
    return Boolean(bundleId && teamId && keyId && privateKey);
  }

  async verifyIdentityToken(identityToken: string): Promise<AppleProfile> {
    const { bundleId } = this.config;
    if (!bundleId) throw new AppleTokenError('APPLE_BUNDLE_ID is not set');

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(identityToken, this.keys, {
        issuer: APPLE_ISSUER,
        audience: bundleId,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat'],
      }));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.debug(`Apple identity token refused: ${reason}`);
      throw new AppleTokenError('Apple identity token refused');
    }
    if (typeof payload.sub !== 'string' || !payload.sub) {
      throw new AppleTokenError('Apple identity token has no sub');
    }

    const email =
      typeof payload.email === 'string'
        ? payload.email.trim().toLowerCase() || undefined
        : undefined;
    const isPrivateEmail = isTrue(payload.is_private_email);

    const emailVerified = Boolean(email) && isTrue(payload.email_verified);
    return {
      sub: payload.sub,
      email,
      emailVerified,
      isPrivateEmail,
      issuedAt: typeof payload.iat === 'number' ? payload.iat : undefined,
    };
  }

  async exchangeCode(authorizationCode: string): Promise<string> {
    const data = await this.post<{ refresh_token?: string }>(APPLE_TOKEN_URL, {
      code: authorizationCode,
      grant_type: 'authorization_code',
    });
    if (!data?.refresh_token) {
      throw new AppleApiError('Apple returned no refresh token');
    }
    return data.refresh_token;
  }

  async revokeRefreshToken(refreshToken: string): Promise<void> {
    await this.post(APPLE_REVOKE_URL, {
      token: refreshToken,
      token_type_hint: 'refresh_token',
    });
  }

  async createClientSecret(now: Date = new Date()): Promise<string> {
    const { bundleId, teamId, keyId } = this.config;
    if (!this.canExchangeCodes() || !bundleId || !teamId || !keyId) {
      throw new AppleApiError(
        'APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY are not all set',
      );
    }
    const iat = Math.floor(now.getTime() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: keyId })
      .setIssuer(teamId)
      .setSubject(bundleId)
      .setAudience(APPLE_ISSUER)
      .setIssuedAt(iat)
      .setExpirationTime(iat + APPLE_CLIENT_SECRET_TTL_SEC)
      .sign(await this.getSigningKey());
  }

  private getSigningKey(): Promise<CryptoKey> {
    this.signingKey ??= importPKCS8(
      normalizePem(this.config.privateKey ?? ''),
      'ES256',
    );
    return this.signingKey;
  }

  private async post<T>(
    url: string,
    fields: Record<string, string>,
  ): Promise<T> {
    const body = new URLSearchParams({
      client_id: this.config.bundleId ?? '',
      client_secret: await this.createClientSecret(),
      ...fields,
    });
    try {
      const res = await this.http.post<T>(url, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      return res.data;
    } catch (err) {
      // Never log the response body or request: they hold tokens.
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      const code = axios.isAxiosError(err)
        ? (err.response?.data as { error?: unknown } | undefined)?.error
        : undefined;
      throw new AppleApiError(
        `Apple ${new URL(url).pathname} failed` +
          (status
            ? ` (${status}${typeof code === 'string' ? ` ${code}` : ''})`
            : ''),
        status,
        typeof code === 'string' ? code : undefined,
      );
    }
  }
}

/** `\n`-escaped newlines (one-line env values) back to real ones. */
export function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, '\n').trim();
}

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}
