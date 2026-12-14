import { changePasswordSchema, updateMeSchema } from './me.dto';

describe('updateMeSchema', () => {
  const parse = (body: unknown) => updateMeSchema.safeParse(body);
  const firstMessage = (body: unknown) => parse(body).error?.issues[0]?.message;

  it('trims and lower-cases', () => {
    expect(
      parse({
        name: '  Treasure  ',
        email: ' User@Example.COM ',
        campus: ' CCI Lekki ',
      }).data,
    ).toEqual({
      name: 'Treasure',
      email: 'user@example.com',
      campus: 'CCI Lekki',
    });
  });

  it('clears campus with "" or null, and leaves it alone when missing', () => {
    expect(parse({ campus: '' }).data).toEqual({ campus: null });
    expect(parse({ campus: '   ' }).data).toEqual({ campus: null });
    expect(parse({ campus: null }).data).toEqual({ campus: null });
    expect(parse({ name: 'A' }).data).toEqual({ name: 'A' });
  });

  it('stores the canonical time zone and refuses unknown ones', () => {
    expect(parse({ timezone: 'africa/lagos' }).data).toEqual({
      timezone: 'Africa/Lagos',
    });
    expect(firstMessage({ timezone: 'Mars/Olympus' })).toMatch(/time zone/);
    expect(firstMessage({ timezone: '' })).toMatch(/time zone/);
  });

  it('needs at least one field (unknown keys are dropped)', () => {
    expect(firstMessage({})).toBe('There’s nothing to save.');
    expect(firstMessage({ emailVerified: true })).toBe(
      'There’s nothing to save.',
    );
  });

  it('moves the email-change confirmation into `confirm`', () => {
    expect(
      parse({ email: 'a@b.co', currentPassword: 'pw', name: 'A' }).data,
    ).toEqual({
      email: 'a@b.co',
      name: 'A',
      confirm: { password: 'pw' },
    });
    expect(
      parse({ email: 'a@b.co', provider: 'google', idToken: ' t ' }).data,
    ).toEqual({
      email: 'a@b.co',
      confirm: { provider: 'google', idToken: 't' },
    });
    expect(
      parse({ email: 'a@b.co', provider: 'apple', identityToken: 't' }).data,
    ).toEqual({
      email: 'a@b.co',
      confirm: { provider: 'apple', identityToken: 't' },
    });
    // No confirmation sent: no `confirm` key (the service decides if it's needed).
    expect(parse({ name: 'A' }).data).not.toHaveProperty('confirm');
  });

  it('a confirmation alone is nothing to save; a provider needs its token', () => {
    expect(firstMessage({ currentPassword: 'pw' })).toBe(
      'There’s nothing to save.',
    );
    expect(firstMessage({ email: 'a@b.co', provider: 'google' })).toBe(
      'Please sign in with Google again.',
    );
    expect(
      firstMessage({ email: 'a@b.co', provider: 'apple', idToken: 't' }),
    ).toBe('Please sign in with Apple again.');
    expect(firstMessage({ email: 'a@b.co', provider: 'facebook' })).toBe(
      'Please confirm with Google or Apple.',
    );
    expect(firstMessage({ email: 'a@b.co', currentPassword: '' })).toBe(
      'Please enter your current password.',
    );
  });

  it('refuses a blank or long name and a bad email', () => {
    expect(firstMessage({ name: '   ' })).toBe('Please add your name.');
    expect(firstMessage({ name: 'x'.repeat(81) })).toMatch(/too long/);
    expect(parse({ name: 'x'.repeat(80) }).success).toBe(true);
    expect(firstMessage({ email: 'not-an-email' })).toBe(
      'Please enter a valid email address.',
    );
    expect(firstMessage({ campus: 'x'.repeat(101) })).toMatch(/too long/);
  });
});

describe('changePasswordSchema', () => {
  it('needs both passwords', () => {
    expect(
      changePasswordSchema.safeParse({ newPassword: 'x' }).error?.issues[0]
        ?.message,
    ).toBe('Please enter your current password.');
    expect(
      changePasswordSchema.safeParse({ currentPassword: 'x', newPassword: '' })
        .error?.issues[0]?.message,
    ).toBe('Please enter a new password.');
  });
});
