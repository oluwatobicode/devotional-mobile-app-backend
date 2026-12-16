import { AUDIT_USER_ID_KEYS } from './audit-meta';

describe('AUDIT_USER_ID_KEYS', () => {
  // every meta key that can hold a user id, and where it comes from
  const WHERE: Record<string, string> = {
    userId: 'circle.remove-member, report.remove-member, report.suspend-user',
    newOwnerId: 'circle.remove-member, report.remove-member (owner removed)',
    from: 'circle.transfer (old owner)',
    to: 'circle.transfer (new owner)',
    targetId: 'report.view (summary of a report about a person)',
    itemId: 'report.* and report.dismiss about a person',
  };

  it('lists exactly the keys documented here (add a key in both places)', () => {
    expect([...AUDIT_USER_ID_KEYS].sort()).toEqual(Object.keys(WHERE).sort());
  });
});
