import { OAuth2Client } from 'google-auth-library';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWTPayload,
} from 'jose';
import { GoogleAuthService, GoogleTokenError } from './google-auth.service';

/**
 * Real google-auth-library verification, with Google's certificates replaced
 * by a key made here (no network).
 */
const IOS_CLIENT = 'ios-client.apps.googleusercontent.com';
const ANDROID_CLIENT = 'android-client.apps.googleusercontent.com';
const KID = 'google-test-kid';

let signingKey: CryptoKey;
let client: OAuth2Client;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  const pem = await exportSPKI(pair.publicKey);
  client = new OAuth2Client();
  jest
    .spyOn(client, 'getFederatedSignonCertsAsync')
    .mockResolvedValue({ certs: { [KID]: pem }, format: 'PEM' } as never);
});

function idToken(claims: JWTPayload = {}, aud = IOS_CLIENT): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    email: 'Ada@Example.com',
    email_verified: true,
    name: 'Ada Lovelace',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KID, typ: 'JWT' })
    .setIssuer('https://accounts.google.com')
    .setAudience(aud)
    .setSubject('google-sub-1')
    .setIssuedAt(now - 10)
    .setExpirationTime(now + 600)
    .sign(signingKey);
}

const service = (ids = [IOS_CLIENT, ANDROID_CLIENT]) =>
  new GoogleAuthService(ids, client);

describe('GoogleAuthService', () => {
  it('accepts a token for any allowed client id', async () => {
    await expect(service().verifyIdToken(await idToken())).resolves.toEqual({
      sub: 'google-sub-1',
      email: 'ada@example.com',
      emailVerified: true,
      name: 'Ada Lovelace',
      issuedAt: expect.any(Number) as number,
    });
    await expect(
      service().verifyIdToken(await idToken({}, ANDROID_CLIENT)),
    ).resolves.toMatchObject({ sub: 'google-sub-1' });
  });

  it('rejects a token for another audience', async () => {
    await expect(
      service().verifyIdToken(
        await idToken({}, 'someone-else.apps.googleusercontent.com'),
      ),
    ).rejects.toBeInstanceOf(GoogleTokenError);
  });

  it('reports email_verified: false as an unverified email', async () => {
    await expect(
      service().verifyIdToken(await idToken({ email_verified: false })),
    ).resolves.toMatchObject({
      email: 'ada@example.com',
      emailVerified: false,
    });
    await expect(
      service().verifyIdToken(await idToken({ email_verified: undefined })),
    ).resolves.toMatchObject({ emailVerified: false });
  });

  it('rejects a garbage token', async () => {
    await expect(service().verifyIdToken('not.a.jwt')).rejects.toBeInstanceOf(
      GoogleTokenError,
    );
  });

  it('is not configured without client ids', async () => {
    const unconfigured = service([]);
    expect(unconfigured.isConfigured()).toBe(false);
    await expect(
      unconfigured.verifyIdToken(await idToken()),
    ).rejects.toBeInstanceOf(GoogleTokenError);
  });
});
