import {
  ChallengeKind,
  CircleBadge,
  CircleRole,
  CircleType,
} from '../../generated/prisma/client';
import { heirOf } from './circle-membership';
import {
  inviteLastDay,
  maxMembersFor,
  minutesToStore,
  toCircle,
  type CircleRow,
} from './circle.mapper';
import {
  acceptInviteSchema,
  circleNotifySchema,
  createCircleSchema,
  updateCircleSchema,
  updateMemberSchema,
} from './dto/circle.dto';
import {
  INVITE_CODE_LETTERS,
  makeInviteCode,
  normalizeInviteCode,
} from './invite-code';

const member = (
  userId: string,
  name: string,
  extra: Partial<CircleRow['members'][number]> = {},
): CircleRow['members'][number] => ({
  userId,
  role: CircleRole.DOER,
  badge: null,
  notifyFinishes: true,
  notifyNudges: true,
  notifyEvening: false,
  user: { name },
  ...extra,
});

const row = (extra: Partial<CircleRow> = {}): CircleRow => ({
  id: 'c1',
  name: 'Adeyemi family',
  type: CircleType.FAMILY,
  maxMembers: 12,
  standInGapPerWeek: 1,
  challengeStartOn: new Date('2026-12-08T00:00:00.000Z'),
  challengeMinutes: null,
  createdAt: new Date('2026-12-08T10:00:00.000Z'),
  invites: [],
  challenge: {
    id: 'prayer-21',
    title: '21 Days of Prayer',
    kind: ChallengeKind.PRAYER,
    days: 21,
    rule: 'Pray {minutes} min daily',
    minutes: 30,
  },
  members: [
    member('u-owner', 'Tobi', { badge: CircleBadge.OWNER }),
    member('u-admin', 'Mummy', { badge: CircleBadge.ADMIN }),
    member('u-me', 'Bisi', {
      role: CircleRole.SUPPORTER,
      notifyNudges: false,
      notifyEvening: true,
    }),
  ],
  ...extra,
});

describe('circle mapper', () => {
  it('builds the app’s Circle, with the viewer’s own switches and display info only', () => {
    expect(toCircle(row(), 'u-me')).toEqual({
      id: 'c1',
      name: 'Adeyemi family',
      type: 'family',
      inviteCode: null,
      inviteExpiresOn: null,
      maxMembers: 12,
      standInGapPerWeek: 1,
      challenge: {
        id: 'prayer-21',
        label: '21 Days of Prayer',
        rule: 'Pray 30 min daily',
        minutes: 30,
        startedOn: '2026-12-08',
        totalDays: 21,
      },
      members: [
        {
          id: 'u-owner',
          name: 'Tobi',
          color: 'green',
          role: 'doer',
          badge: 'owner',
          doneToday: false,
          detail: '',
        },
        {
          id: 'u-admin',
          name: 'Mummy',
          color: 'coral',
          role: 'doer',
          badge: 'admin',
          doneToday: false,
          detail: '',
        },
        {
          id: 'u-me',
          name: 'Bisi',
          color: 'teal',
          role: 'supporter',
          doneToday: false,
          detail: '',
        },
      ],
      testimonies: [],
      requests: [],
      partner: null,
      notify: { finishes: true, nudges: false, evening: true },
    });
  });

  it('leaves minutes out for a reading challenge', () => {
    const circle = toCircle(
      row({
        challenge: {
          id: 'psalms-7',
          title: '7 days of Psalms',
          kind: ChallengeKind.READING,
          days: 7,
          rule: 'Read 1 psalm daily',
          minutes: null,
        },
      }),
      'u-me',
    );
    expect(circle.challenge).toEqual({
      id: 'psalms-7',
      label: '7 days of Psalms',
      rule: 'Read 1 psalm daily',
      startedOn: '2026-12-08',
      totalDays: 7,
    });
  });

  it('gives a partner circle the partner placeholder, pointing at the other member', () => {
    const partner = row({
      type: CircleType.PARTNER,
      maxMembers: 2,
      challenge: null,
      members: [
        member('u-owner', 'Tobi', { badge: CircleBadge.OWNER }),
        member('u-me', 'Bisi'),
      ],
    });
    expect(toCircle(partner, 'u-me').partner).toEqual({
      partnerId: 'u-owner',
      streak: 0,
      focus: '',
      todayTracks: [],
    });
    expect(
      toCircle({ ...partner, members: partner.members.slice(0, 1) }, 'u-owner')
        .partner?.partnerId,
    ).toBe('');
    expect(toCircle(partner, 'u-me').challenge).toBeNull();
  });

  it('uses the circle’s own minutes for a prayer challenge, in minutes and the rule', () => {
    const circle = toCircle(row({ challengeMinutes: 45 }), 'u-me');
    expect(circle.challenge).toMatchObject({
      minutes: 45,
      rule: 'Pray 45 min daily',
    });
    expect(minutesToStore(ChallengeKind.PRAYER, 45)).toBe(45);
    expect(minutesToStore(ChallengeKind.PRAYER, undefined)).toBeNull();
    expect(minutesToStore(ChallengeKind.READING, 45)).toBeNull();
  });

  it('shows the live invite code until it expires, with its last day on the viewer’s calendar', () => {
    const now = new Date('2026-12-15T10:00:00.000Z');
    const expiresAt = new Date('2026-12-22T10:00:00.000Z');
    const live = row({ invites: [{ code: 'LAMBA-7Q2K', expiresAt }] });
    expect(
      toCircle(live, { userId: 'u-me', timeZone: 'Africa/Lagos', now }),
    ).toMatchObject({
      inviteCode: 'LAMBA-7Q2K',
      inviteExpiresOn: '2026-12-22',
    });
    expect(
      toCircle(live, { userId: 'u-me', now: new Date(expiresAt) }),
    ).toMatchObject({ inviteCode: null, inviteExpiresOn: null });
    // 23:30 UTC is already the next day in Lagos.
    expect(
      inviteLastDay(new Date('2026-12-22T23:30:00.000Z'), 'Africa/Lagos'),
    ).toBe('2026-12-23');
  });

  it('caps partner circles at 2 and the others at 12', () => {
    expect(maxMembersFor(CircleType.PARTNER)).toBe(2);
    expect(maxMembersFor(CircleType.FAMILY)).toBe(12);
    expect(maxMembersFor(CircleType.GROUP)).toBe(12);
  });
});

describe('ownership handover order', () => {
  it('the oldest admin, then the oldest member', () => {
    expect(
      heirOf([
        { id: 'a', badge: null },
        { id: 'b', badge: CircleBadge.ADMIN },
        { id: 'c', badge: CircleBadge.ADMIN },
      ])?.id,
    ).toBe('b');
    expect(
      heirOf([
        { id: 'a', badge: null },
        { id: 'b', badge: null },
      ])?.id,
    ).toBe('a');
    expect(heirOf([])).toBeUndefined();
  });
});

describe('invite codes', () => {
  it('makes LAMBA-XXXX-XXXX from 8 of the app’s letters (no 0 O 1 I L)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const code = makeInviteCode();
      expect(code).toMatch(/^LAMBA-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
      expect(normalizeInviteCode(code)).toBe(code);
      seen.add(code);
    }
    expect(seen.size).toBe(200);
    expect(INVITE_CODE_LETTERS).not.toMatch(/[01OIL]/);
    expect(INVITE_CODE_LETTERS).toHaveLength(31);
  });

  it('normalises what people type, like the app’s normalizeCode', () => {
    for (const input of [
      'LAMBA-7Q2K',
      'lamba-7q2k',
      ' Lamba 7Q2K ',
      'LAMBA7Q2K',
      '7q2k',
    ]) {
      expect(normalizeInviteCode(input)).toBe('LAMBA-7Q2K');
    }
    for (const input of [
      '',
      'LAMBA-',
      'LAMBA-7Q2',
      'LAMBA-7Q2KX',
      'LAMBA-0OIL',
      'LAMBA-7Q2K-M4X',
      'LAMBA-7Q2K-M4XPA',
      'LAMBA-7Q2K-M4X0',
    ]) {
      expect(normalizeInviteCode(input)).toBeNull();
    }
  });

  it('normalises 8-character codes to LAMBA-XXXX-XXXX however they are typed', () => {
    for (const input of [
      'LAMBA-7Q2K-M4XP',
      'lamba-7q2k-m4xp',
      'LAMBA-7Q2KM4XP',
      'LAMBA7Q2KM4XP',
      ' 7q2k m4xp ',
      '7Q2K-M4XP',
    ]) {
      expect(normalizeInviteCode(input)).toBe('LAMBA-7Q2K-M4XP');
    }
  });
});

describe('circle DTOs', () => {
  it('takes the app’s NewCircle as is, challenge object included', () => {
    const parsed = createCircleSchema.parse({
      name: '  Cell group  ',
      type: 'group',
      challenge: {
        id: 'prayer-21',
        label: '21 Days of Prayer',
        rule: 'Pray 45 min daily',
        minutes: 45,
        startedOn: '2026-12-15',
        totalDays: 21,
      },
    });
    expect(parsed.name).toBe('Cell group');
    expect(parsed.type).toBe(CircleType.GROUP);
    expect(parsed.challenge?.id).toBe('prayer-21');
    expect(
      createCircleSchema.parse({ name: 'x', type: 'partner', challenge: null })
        .challenge,
    ).toBeNull();
  });

  it('refuses a missing name, a long name, an unknown type, the church type', () => {
    for (const body of [
      { name: '   ', type: 'family', challenge: null },
      { name: 'x'.repeat(41), type: 'family', challenge: null },
      { name: 'x', type: 'church', challenge: null },
      { name: 'x', type: 'family', challenge: { minutes: 30 } },
    ]) {
      expect(createCircleSchema.safeParse(body).success).toBe(false);
    }
  });

  it('a PATCH needs a name or a challenge; null stops the challenge', () => {
    expect(updateCircleSchema.safeParse({}).success).toBe(false);
    expect(updateCircleSchema.parse({ challenge: null })).toEqual({
      challenge: null,
    });
    expect(updateCircleSchema.parse({ name: 'New' })).toEqual({ name: 'New' });
  });

  it('challenge minutes: the app’s stepper range, 5 to 120', () => {
    const withMinutes = (minutes: unknown) =>
      createCircleSchema.safeParse({
        name: 'x',
        type: 'group',
        challenge: { id: 'prayer-21', minutes },
      }).success;
    expect(withMinutes(5)).toBe(true);
    expect(withMinutes(120)).toBe(true);
    expect(withMinutes(4)).toBe(false);
    expect(withMinutes(121)).toBe(false);
    expect(withMinutes(30.5)).toBe(false);
  });

  it('accept: doer or supporter; member PATCH: role and / or badge (admin or null)', () => {
    expect(acceptInviteSchema.parse({ role: 'supporter' })).toEqual({
      role: CircleRole.SUPPORTER,
    });
    expect(acceptInviteSchema.safeParse({ role: 'owner' }).success).toBe(false);
    expect(acceptInviteSchema.safeParse({}).success).toBe(false);
    expect(updateMemberSchema.parse({ badge: 'admin' })).toEqual({
      badge: CircleBadge.ADMIN,
    });
    expect(updateMemberSchema.parse({ badge: null, role: 'doer' })).toEqual({
      badge: null,
      role: CircleRole.DOER,
    });
    expect(updateMemberSchema.safeParse({ badge: 'owner' }).success).toBe(
      false,
    );
    expect(updateMemberSchema.safeParse({}).success).toBe(false);
  });

  it('switches: booleans only, at least one', () => {
    expect(circleNotifySchema.safeParse({}).success).toBe(false);
    expect(circleNotifySchema.safeParse({ evening: 'yes' }).success).toBe(
      false,
    );
    expect(circleNotifySchema.parse({ evening: true })).toEqual({
      evening: true,
    });
  });
});
