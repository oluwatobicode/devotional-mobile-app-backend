import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { env } from '../../config/env.validation';

/** Overrides GOOGLE_CLIENT_IDS (tests). */
export const GOOGLE_CLIENT_IDS = Symbol('GOOGLE_CLIENT_IDS');
/** Overrides the OAuth2Client (unit tests stub its certificate fetch). */
export const GOOGLE_OAUTH_CLIENT = Symbol('GOOGLE_OAUTH_CLIENT');

/** What we use from a verified Google ID token. */
export interface GoogleProfile {
  sub: string;
  email?: string;
  /** Google's `email_verified`. */
  emailVerified: boolean;
  name?: string;
  /** The token's `iat` (seconds since the epoch): how fresh the sign-in is. */
  issuedAt?: number;
}

/** The token was not a valid Google ID token for one of our client IDs. */
export class GoogleTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleTokenError';
  }
}

/**
 * The only file that talks to Google (docs/backend.md section 6). Checks the
 * app's ID token (signature against Google's certificates, issuer, expiry and
 * audience = one of GOOGLE_CLIENT_IDS: iOS, Android, web).
 */
@Injectable()
export class GoogleAuthService {
  private readonly logger = new Logger(GoogleAuthService.name);
  private readonly clientIds: string[];
  private readonly client: OAuth2Client;

  constructor(
    @Optional() @Inject(GOOGLE_CLIENT_IDS) clientIds?: string[],
    @Optional() @Inject(GOOGLE_OAUTH_CLIENT) client?: OAuth2Client,
  ) {
    this.clientIds = clientIds ?? env.GOOGLE_CLIENT_IDS ?? [];
    // The client caches Google's certificates until their Cache-Control expiry.
    this.client = client ?? new OAuth2Client();
  }

  /** False until GOOGLE_CLIENT_IDS is set: the endpoint then answers 503. */
  isConfigured(): boolean {
    return this.clientIds.length > 0;
  }

  async verifyIdToken(idToken: string): Promise<GoogleProfile> {
    if (!this.isConfigured()) {
      throw new GoogleTokenError('GOOGLE_CLIENT_IDS is not set');
    }
    let payload: TokenPayload | undefined;
    try {
      const ticket = await this.client.verifyIdToken({
        idToken,
        audience: this.clientIds,
      });
      payload = ticket.getPayload();
    } catch (err) {
      // The library appends the token's payload after a colon: log only the reason.
      const reason = err instanceof Error ? err.message.split(':')[0] : '';
      this.logger.debug(`Google ID token refused: ${reason.slice(0, 100)}`);
      throw new GoogleTokenError('Google ID token refused');
    }
    if (!payload?.sub) throw new GoogleTokenError('Google ID token has no sub');

    return {
      sub: payload.sub,
      email: payload.email?.trim().toLowerCase() || undefined,
      emailVerified: payload.email_verified === true,
      name: payload.name?.trim() || undefined,
      issuedAt: typeof payload.iat === 'number' ? payload.iat : undefined,
    };
  }
}
