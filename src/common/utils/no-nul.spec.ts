import { containsNul, hasNul, NUL_MESSAGE, safeString } from './no-nul';

describe('no-nul', () => {
  it('safeString refuses NUL with its own message and keeps other checks', () => {
    const schema = safeString().trim().min(1).max(5);
    expect(schema.parse(' ab ')).toBe('ab');
    const r = schema.safeParse('a\u0000b');
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].message).toBe(NUL_MESSAGE);
    expect(schema.safeParse('toolong').success).toBe(false);
  });

  it('hasNul and containsNul', () => {
    expect(hasNul('a\u0000')).toBe(true);
    expect(hasNul('abc')).toBe(false);
    expect(containsNul({ a: [1, null, { b: 'x' }] })).toBe(false);
    expect(containsNul({ a: [1, null, { b: 'x\u0000' }] })).toBe(true);
    expect(containsNul('\u0000')).toBe(true);
    expect(containsNul(undefined)).toBe(false);
  });

  it('a very deep value does not overflow the stack', () => {
    let deep: unknown = 'x\u0000';
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(containsNul(deep)).toBe(true);
  });
});
