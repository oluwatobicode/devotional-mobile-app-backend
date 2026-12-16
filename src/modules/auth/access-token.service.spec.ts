import { SignJWT } from 'jose';
import { AccessTokenError, AccessTokenService } from './access-token.service';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  ACCESS_TOKEN_TTL_SEC,
} from './auth.constants';

const SECRET = 'a'.repeat(32);
const auth = { userId: 'user-1', sessionId: 'session-1' };

const reason = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (err) {
    return err instanceof AccessTokenError ? err.reason : String(err);
  }
};

describe('AccessTokenService', () => {
  const tokens = new AccessTokenService(SECRET);

  it('signs a 15-minute HS256 token with sub, sid, jti, iss, aud that verifies', async () => {
    const { accessToken, expiresIn } = await tokens.sign(auth);
    expect(expiresIn).toBe(ACCESS_TOKEN_TTL_SEC);
    expect(expiresIn).toBe(900);

    const decode = (part: string): Record<string, unknown> =>
      JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<
        string,
        unknown
      >;
    const [header, payload] = accessToken.split('.').slice(0, 2).map(decode);
    expect(header).toMatchObject({ alg: 'HS256' });
    expect(payload).toMatchObject({
      sub: 'user-1',
      sid: 'session-1',
      iss: ACCESS_TOKEN_ISSUER,
      aud: ACCESS_TOKEN_AUDIENCE,
    });
    expect(typeof payload.jti).toBe('string');
    expect(Number(payload.exp) - Number(payload.iat)).toBe(900);
    // Nothing else (no email, no name) rides in the token.
    expect(Object.keys(payload).sort()).toEqual(
      ['aud', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub'].sort(),
    );

    await expect(tokens.verify(accessToken)).resolves.toEqual(auth);
  });

  it('each token gets its own jti', async () => {
    const a = await tokens.sign(auth);
    const b = await tokens.sign(auth);
    expect(a.accessToken).not.toBe(b.accessToken);
  });

  it('refuses a token signed with another secret', async () => {
    const other = new AccessTokenService('b'.repeat(32));
    const { accessToken } = await other.sign(auth);
    expect(await reason(tokens.verify(accessToken))).toBe('invalid');
  });

  it('refuses an expired token as expired', async () => {
    const issued = new Date('2026-12-12T10:00:00Z');
    const { accessToken } = await tokens.sign(auth, issued);
    const justBefore = new Date(issued.getTime() + 899_000);
    const after = new Date(issued.getTime() + 901_000);
    await expect(tokens.verify(accessToken, justBefore)).resolves.toEqual(auth);
    expect(await reason(tokens.verify(accessToken, after))).toBe('expired');
  });

  it('refuses a token for another audience or issuer', async () => {
    const key = new TextEncoder().encode(SECRET);
    const build = (aud: string, iss: string) =>
      new SignJWT({ sid: 'session-1' })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject('user-1')
        .setJti('j')
        .setIssuer(iss)
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(key);

    expect(
      await reason(tokens.verify(await build('admin', ACCESS_TOKEN_ISSUER))),
    ).toBe('invalid');
    expect(
      await reason(tokens.verify(await build(ACCESS_TOKEN_AUDIENCE, 'other'))),
    ).toBe('invalid');
  });

  it('refuses a token without sid, an alg=none token and garbage', async () => {
    const key = new TextEncoder().encode(SECRET);
    const noSid = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-1')
      .setJti('j')
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setAudience(ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(key);
    expect(await reason(tokens.verify(noSid))).toBe('invalid');

    const { accessToken } = await tokens.sign(auth);
    const [, payload] = accessToken.split('.');
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${payload}.`;
    expect(await reason(tokens.verify(none))).toBe('invalid');
    expect(await reason(tokens.verify('not-a-jwt'))).toBe('invalid');
    expect(await reason(tokens.verify(''))).toBe('invalid');
  });

  it('staff tokens (block 5.2): 12 hours, audience lamba-admin; neither kind verifies as the other', async () => {
    const now = new Date('2026-12-15T09:00:00Z');
    const admin = await tokens.sign(auth, now, 'admin');
    expect(admin.expiresIn).toBe(12 * 60 * 60);
    const payload = JSON.parse(
      Buffer.from(admin.accessToken.split('.')[1], 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(payload.aud).toBe('lamba-admin');

    await expect(
      tokens.verify(admin.accessToken, now, 'admin'),
    ).resolves.toEqual(auth);
    expect(await reason(tokens.verify(admin.accessToken, now))).toBe('invalid');
    const app = await tokens.sign(auth, now);
    expect(await reason(tokens.verify(app.accessToken, now, 'admin'))).toBe(
      'invalid',
    );

    const later = new Date(now.getTime() + 12 * 60 * 60 * 1000);
    expect(await reason(tokens.verify(admin.accessToken, later, 'admin'))).toBe(
      'expired',
    );
  });
});
