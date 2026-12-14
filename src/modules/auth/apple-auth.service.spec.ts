import type { AxiosInstance } from 'axios';
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  jwtVerify,
  SignJWT,
  type CryptoKey,
  type JWTPayload,
} from 'jose';
import {
  APPLE_CLIENT_SECRET_TTL_SEC,
  APPLE_ISSUER,
  APPLE_REVOKE_URL,
  APPLE_TOKEN_URL,
  AppleApiError,
  AppleAuthService,
  AppleTokenError,
  type AppleAuthConfig,
} from './apple-auth.service';

/** Everything runs on keys made here: no calls to Apple. */
const BUNDLE_ID = 'com.treasure.lamba';
const KID = 'apple-test-kid';

let appleSigningKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
let p8Public: CryptoKey;
let config: AppleAuthConfig;

beforeAll(async () => {
  const apple = await generateKeyPair('RS256', { extractable: true });
  appleSigningKey = apple.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(apple.publicKey)), kid: KID, alg: 'RS256' };
  jwks = createLocalJWKSet({ keys: [jwk] });

  const p8 = await generateKeyPair('ES256', { extractable: true });
  p8Public = p8.publicKey;
  config = {
    bundleId: BUNDLE_ID,
    teamId: 'TEAM123456',
    keyId: 'KEY1234567',
    // One-line env value with escaped newlines, as in .env files.
    privateKey: (await exportPKCS8(p8.privateKey)).replace(/\n/g, '\\n'),
  };
});

function identityToken(
  claims: JWTPayload = {},
  opts: { key?: CryptoKey; iss?: string; aud?: string; exp?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    email: 'ada@example.com',
    email_verified: 'true',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(opts.iss ?? APPLE_ISSUER)
    .setAudience(opts.aud ?? BUNDLE_ID)
    .setSubject('001234.apple-user.0001')
    .setIssuedAt(now - 10)
    .setExpirationTime(opts.exp ?? now + 600)
    .sign(opts.key ?? appleSigningKey);
}

function makeService(
  overrides: { config?: AppleAuthConfig; post?: jest.Mock } = {},
) {
  const post = overrides.post ?? jest.fn().mockResolvedValue({ data: {} });
  const service = new AppleAuthService(overrides.config ?? config, jwks, {
    post,
  } as unknown as AxiosInstance);
  return { service, post };
}

/** The form body sent in the n-th HTTP call. */
const formOf = (post: jest.Mock, call = 0) =>
  Object.fromEntries(
    new URLSearchParams((post.mock.calls[call] as [string, string])[1]),
  );

describe('AppleAuthService.verifyIdentityToken', () => {
  it('accepts a valid token and returns sub, the verified email and iat', async () => {
    const { service } = makeService();
    const now = Math.floor(Date.now() / 1000);
    await expect(
      service.verifyIdentityToken(await identityToken()),
    ).resolves.toEqual({
      sub: '001234.apple-user.0001',
      email: 'ada@example.com',
      emailVerified: true,
      isPrivateEmail: false,
      issuedAt: expect.any(Number) as number,
    });
    const { issuedAt } = await service.verifyIdentityToken(
      await identityToken(),
    );
    expect(Math.abs(issuedAt! - (now - 10))).toBeLessThanOrEqual(2);
  });

  it.each([
    ['true (boolean)', true, true],
    ['"true" (string)', 'true', true],
    ['false (boolean)', false, false],
    ['"false" (string)', 'false', false],
    ['missing', undefined, false],
    ['something else', 'yes', false],
  ])(
    'email_verified %s → emailVerified %s',
    async (_label, emailVerified, expected) => {
      const { service } = makeService();
      const token = await identityToken({ email_verified: emailVerified });
      await expect(service.verifyIdentityToken(token)).resolves.toMatchObject({
        emailVerified: expected,
      });
    },
  );

  it('a private relay email needs email_verified like any other', async () => {
    const { service } = makeService();
    const relay = { email: 'x7k2@privaterelay.appleid.com' };
    await expect(
      service.verifyIdentityToken(
        await identityToken({
          ...relay,
          email_verified: 'true',
          is_private_email: 'true',
        }),
      ),
    ).resolves.toMatchObject({
      ...relay,
      emailVerified: true,
      isPrivateEmail: true,
    });
    await expect(
      service.verifyIdentityToken(
        await identityToken({
          ...relay,
          email_verified: undefined,
          is_private_email: true,
        }),
      ),
    ).resolves.toMatchObject({ emailVerified: false, isPrivateEmail: true });
  });

  it('accepts a returning sign-in that carries only sub', async () => {
    const { service } = makeService();
    const token = await identityToken({
      email: undefined,
      email_verified: undefined,
    });
    await expect(service.verifyIdentityToken(token)).resolves.toEqual({
      sub: '001234.apple-user.0001',
      email: undefined,
      emailVerified: false,
      isPrivateEmail: false,
      issuedAt: expect.any(Number) as number,
    });
  });

  it.each([
    ['wrong audience', { aud: 'com.someone.else' }],
    ['wrong issuer', { iss: 'https://accounts.google.com' }],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 60 }],
  ])('rejects a token with the %s', async (_label, opts) => {
    const { service } = makeService();
    await expect(
      service.verifyIdentityToken(await identityToken({}, opts)),
    ).rejects.toBeInstanceOf(AppleTokenError);
  });

  it('rejects a bad signature', async () => {
    const { service } = makeService();
    await expect(
      service.verifyIdentityToken(await identityToken({}, { key: otherKey })),
    ).rejects.toBeInstanceOf(AppleTokenError);
    const valid = await identityToken();
    const [h, p] = valid.split('.');
    await expect(
      service.verifyIdentityToken(`${h}.${p}.${'A'.repeat(342)}`),
    ).rejects.toBeInstanceOf(AppleTokenError);
  });

  it('rejects anything when the bundle id is not set', async () => {
    const { service } = makeService({ config: {} });
    expect(service.isConfigured()).toBe(false);
    await expect(
      service.verifyIdentityToken(await identityToken()),
    ).rejects.toBeInstanceOf(AppleTokenError);
  });
});

describe('AppleAuthService client secret', () => {
  it('is an ES256 JWT with kid, iss = team, sub = bundle id, aud = Apple, short expiry, and verifies with the matching public key', async () => {
    const { service } = makeService();
    const now = new Date();
    const secret = await service.createClientSecret(now);

    expect(decodeProtectedHeader(secret)).toEqual({
      alg: 'ES256',
      kid: 'KEY1234567',
    });
    const { payload } = await jwtVerify(secret, p8Public, {
      algorithms: ['ES256'],
      issuer: 'TEAM123456',
      subject: BUNDLE_ID,
      audience: APPLE_ISSUER,
      currentDate: now,
    });
    const iat = Math.floor(now.getTime() / 1000);
    expect(payload.iat).toBe(iat);
    expect(payload.exp).toBe(iat + APPLE_CLIENT_SECRET_TTL_SEC);
    expect(APPLE_CLIENT_SECRET_TTL_SEC).toBeLessThanOrEqual(15 * 60);
  });

  it('needs the team id, key id and private key', async () => {
    const { service } = makeService({ config: { bundleId: BUNDLE_ID } });
    expect(service.isConfigured()).toBe(true);
    expect(service.canExchangeCodes()).toBe(false);
    await expect(service.createClientSecret()).rejects.toBeInstanceOf(
      AppleApiError,
    );
  });
});

describe('AppleAuthService.exchangeCode', () => {
  it('posts the code with a client secret and returns the refresh token', async () => {
    const post = jest
      .fn()
      .mockResolvedValue({ data: { refresh_token: 'r.apple', id_token: 'x' } });
    const { service } = makeService({ post });

    await expect(service.exchangeCode('c.code')).resolves.toBe('r.apple');
    expect(post).toHaveBeenCalledTimes(1);
    expect((post.mock.calls[0] as [string, string])[0]).toBe(APPLE_TOKEN_URL);
    const form = formOf(post);
    expect(form).toMatchObject({
      client_id: BUNDLE_ID,
      code: 'c.code',
      grant_type: 'authorization_code',
    });
    await jwtVerify(form.client_secret, p8Public, { audience: APPLE_ISSUER });
  });

  it('throws AppleApiError when Apple refuses or sends no refresh token', async () => {
    const refused = jest.fn().mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 400, data: { error: 'invalid_grant' } },
      }),
    );
    await expect(
      makeService({ post: refused }).service.exchangeCode('c.code'),
    ).rejects.toThrow(/auth\/token failed \(400 invalid_grant\)/);

    const empty = jest.fn().mockResolvedValue({ data: {} });
    await expect(
      makeService({ post: empty }).service.exchangeCode('c.code'),
    ).rejects.toBeInstanceOf(AppleApiError);
  });
});

describe('AppleAuthService.revokeRefreshToken (account deletion)', () => {
  it('posts the plain token to Apple’s revoke endpoint', async () => {
    const { service, post } = makeService();
    await service.revokeRefreshToken('apple-refresh-token');
    expect((post.mock.calls[0] as [string, string])[0]).toBe(APPLE_REVOKE_URL);
    expect(formOf(post)).toMatchObject({
      client_id: BUNDLE_ID,
      token: 'apple-refresh-token',
      token_type_hint: 'refresh_token',
    });
  });

  it('throws AppleApiError when Apple fails, so the caller can decide', async () => {
    const post = jest.fn().mockRejectedValue(new Error('socket hang up'));
    const { service } = makeService({ post });
    await expect(
      service.revokeRefreshToken('apple-refresh-token'),
    ).rejects.toBeInstanceOf(AppleApiError);
  });
});
