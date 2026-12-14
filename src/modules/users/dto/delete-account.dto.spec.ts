import { deleteAccountSchema } from './delete-account.dto';

const parse = (body: unknown) => deleteAccountSchema.safeParse(body);
const firstMessage = (body: unknown) => parse(body).error?.issues[0]?.message;

describe('deleteAccountSchema', () => {
  it('reads a password confirmation and drops unknown keys', () => {
    expect(parse({ password: ' secret ', extra: 1 }).data).toEqual({
      password: ' secret ',
    });
  });

  it('reads a Google or Apple confirmation', () => {
    expect(parse({ provider: 'google', idToken: ' a.b.c ' }).data).toEqual({
      provider: 'google',
      idToken: 'a.b.c',
    });
    expect(
      parse({ provider: 'apple', identityToken: 'x.y.z', password: 'p' }).data,
    ).toEqual({ provider: 'apple', identityToken: 'x.y.z' });
  });

  it('reads a body with no confirmation as none, so the service asks for what the account needs', () => {
    // A password account gets CONFIRM_WITH_PASSWORD, a Google / Apple one
    // CONFIRM_WITH_PROVIDER (AccountConfirmService), not "enter your password".
    for (const body of [undefined, null, {}, { confirm: 'DELETE' }]) {
      const result = parse(body);
      expect(result.success).toBe(true);
      expect(result.data).toBeUndefined();
    }
  });

  it('asks for the password when a password is sent but isn’t usable', () => {
    expect(firstMessage({ password: '' })).toBe('Please enter your password.');
    expect(firstMessage({ password: 12 })).toBe('Please enter your password.');
    expect(firstMessage({ password: undefined, x: 1 })).toBe(
      'Please enter your password.',
    );
    expect(parse([]).success).toBe(false);
    expect(parse('DELETE').success).toBe(false);
    expect(firstMessage({ password: 'x'.repeat(1001) })).toBe(
      "That isn't your current password",
    );
  });

  it('refuses an unknown provider or a missing token', () => {
    expect(firstMessage({ provider: 'facebook', token: 'x' })).toBe(
      'Please confirm with Google or Apple.',
    );
    expect(firstMessage({ provider: 'google' })).toBe(
      'Please sign in with Google again.',
    );
    expect(firstMessage({ provider: 'apple', identityToken: '  ' })).toBe(
      'Please sign in with Apple again.',
    );
    expect(
      firstMessage({ provider: 'google', idToken: 'x'.repeat(8193) }),
    ).toBe('Please sign in with Google again.');
  });
});
