import { requestId } from './logger.config';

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
