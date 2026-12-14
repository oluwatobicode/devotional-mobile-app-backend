import { toAppUser } from './auth.mapper';

describe('toAppUser', () => {
  const row = {
    id: 'u1',
    name: 'Treasure Odetokun',
    email: 'user@example.com',
    emailVerifiedAt: null,
    createdAt: new Date('2026-11-02T10:00:00Z'),
    campus: null,
  };

  it('builds the app’s User shape, leaving campus out when unset', () => {
    const user = toAppUser(row);
    expect(user).toEqual({
      id: 'u1',
      name: 'Treasure Odetokun',
      email: 'user@example.com',
      emailVerified: false,
      joinedAt: '2026-11-02T10:00:00.000Z',
    });
    expect('campus' in user).toBe(false);
  });

  it('sets emailVerified from emailVerifiedAt and includes campus', () => {
    expect(
      toAppUser({
        ...row,
        emailVerifiedAt: new Date('2026-11-03T00:00:00Z'),
        campus: 'CCI Lekki',
      }),
    ).toEqual({
      id: 'u1',
      name: 'Treasure Odetokun',
      email: 'user@example.com',
      emailVerified: true,
      joinedAt: '2026-11-02T10:00:00.000Z',
      campus: 'CCI Lekki',
    });
  });

  it('never copies other fields (password hash, data key) through', () => {
    const user = toAppUser({
      ...row,
      passwordHash: '$2b$12$secret',
      dekWrapped: Buffer.from('key'),
    } as Parameters<typeof toAppUser>[0]);
    expect(Object.keys(user).sort()).toEqual(
      ['email', 'emailVerified', 'id', 'joinedAt', 'name'].sort(),
    );
  });
});
