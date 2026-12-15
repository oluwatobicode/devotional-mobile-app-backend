import {
  registerPushTokenSchema,
  removePushTokenSchema,
} from './push-token.dto';

describe('push token DTOs', () => {
  it('accepts both Expo token spellings and maps the platform', () => {
    expect(
      registerPushTokenSchema.parse({
        token: 'ExponentPushToken[abc-DEF_123]',
        platform: 'ios',
        extra: 1,
      }),
    ).toEqual({ token: 'ExponentPushToken[abc-DEF_123]', platform: 'IOS' });
    expect(
      registerPushTokenSchema.parse({
        token: ' ExpoPushToken[xyz] ',
        platform: 'android',
      }),
    ).toEqual({ token: 'ExpoPushToken[xyz]', platform: 'ANDROID' });
  });

  it.each([
    ['not a token', 'ios'],
    ['ExponentPushToken[]', 'ios'],
    ['ExponentPushToken[abc', 'ios'],
    ['ExponentPushToken[a b]', 'ios'],
    ['exponentpushtoken[abc]', 'ios'],
    ['FakePushToken[abc]', 'ios'],
    [`ExponentPushToken[${'a'.repeat(201)}]`, 'ios'],
    ['ExponentPushToken[abc]', 'web'],
    ['ExponentPushToken[abc]', 'IOS'],
    [42, 'ios'],
  ])('refuses %p on %p', (token, platform) => {
    expect(registerPushTokenSchema.safeParse({ token, platform }).success).toBe(
      false,
    );
  });

  it('delete takes { token }, or nothing for this session’s token', () => {
    expect(removePushTokenSchema.parse({ token: 'ExpoPushToken[a]' })).toBe(
      'ExpoPushToken[a]',
    );
    expect(removePushTokenSchema.parse({})).toBeUndefined();
    expect(removePushTokenSchema.parse(undefined)).toBeUndefined();
    expect(removePushTokenSchema.safeParse({ token: 'nope' }).success).toBe(
      false,
    );
  });
});
