import { logPath, requestId } from './logger.config';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('requestId (x-request-id)', () => {
  it.each(['abc-123', 'A.b_c-9', 'x'.repeat(64)])('uses %s as is', (id) => {
    expect(requestId(id)).toBe(id);
  });

  it.each([
    ['too long', 'x'.repeat(65)],
    ['8 KB', 'x'.repeat(8000)],
    ['spaces', 'abc 123'],
    ['a newline', 'abc\ninjected'],
    ['a slash', 'a/b'],
    ['non-ASCII', 'idé'],
    ['empty', ''],
  ])('replaces one with %s by a UUID', (_, id) => {
    expect(requestId(id)).toMatch(UUID);
  });

  it('generates a UUID when the header is missing or repeated', () => {
    expect(requestId(undefined)).toMatch(UUID);
    expect(requestId(['a', 'b'])).toMatch(UUID);
  });
});

describe('logPath (request log url)', () => {
  it('drops the query string', () => {
    expect(logPath('/v1/sync/pull?since=10')).toBe('/v1/sync/pull');
  });

  it('masks invite codes in the path', () => {
    expect(logPath('/v1/invites/LAMBA-7Q2K-M4XP')).toBe('/v1/invites/:code');
    expect(logPath('/v1/invites/lamba-7q2k/accept')).toBe(
      '/v1/invites/:code/accept',
    );
    expect(logPath('/V1/Invites/7Q2KM4XP/accept?x=1')).toBe(
      '/V1/Invites/:code/accept',
    );
  });

  it('leaves other paths alone', () => {
    expect(logPath('/v1/circles/abc/invite')).toBe('/v1/circles/abc/invite');
    expect(logPath(undefined)).toBeUndefined();
  });
});
