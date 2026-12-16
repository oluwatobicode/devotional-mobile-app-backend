import { CreateStaffError, parseCreateStaffArgs } from './create-staff';

describe('parseCreateStaffArgs (npm run admin:create)', () => {
  it('defaults to SUPER_ADMIN', () => {
    expect(parseCreateStaffArgs(['--email', 'ada@lamba.app'])).toEqual({
      email: 'ada@lamba.app',
      role: 'SUPER_ADMIN',
      resetTotp: false,
      help: false,
    });
  });

  it('reads --name, --role (any case), --reset-totp and --flag=value', () => {
    expect(
      parseCreateStaffArgs([
        '--email=ada@lamba.app',
        '--name',
        'Ada Lovelace',
        '--role',
        'moderator',
        '--reset-totp',
      ]),
    ).toEqual({
      email: 'ada@lamba.app',
      name: 'Ada Lovelace',
      role: 'MODERATOR',
      resetTotp: true,
      help: false,
    });
  });

  it('refuses unknown roles and options, and missing values', () => {
    for (const argv of [
      ['--role', 'OWNER'],
      ['--password', 'x'],
      ['--email'],
      ['--email', '--name'],
    ]) {
      expect(() => parseCreateStaffArgs(argv)).toThrow(CreateStaffError);
    }
  });
});
