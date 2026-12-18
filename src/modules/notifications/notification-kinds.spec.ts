import {
  AVATAR_COLORS,
  avatarOf,
  namesWithOthers,
  NOTIFICATION_KINDS,
  shortVerseText,
  WORD_PUSH_TEXT_MAX,
} from './notification-kinds';
import { skipReason } from './push-switches';

const bisi = { id: 'user-bisi', name: 'Bisi' };

describe('notification kinds', () => {
  it('uses the app’s texts', () => {
    expect(NOTIFICATION_KINDS.milestone.content({ days: 7 }, [])).toEqual({
      title: 'New badge: 7-day streak',
      body: 'A whole week with God. Lamb is throwing a party.',
      icon: 'badge',
      href: '/settings/badges',
    });
    expect(
      NOTIFICATION_KINDS.nudge.content(
        {
          circleId: 'c1',
          circleName: 'Family prayer altar',
          from: bisi,
          day: 8,
          minutes: 30,
        },
        [bisi],
      ),
    ).toMatchObject({
      title: 'Bisi nudged you',
      body: 'Family prayer altar · Day 8. Your 30 minutes are waiting.',
      href: '/circles/c1',
      avatar: { letter: 'B' },
    });
    const nudgeBody = (extra: { day?: number; reading?: boolean }) =>
      NOTIFICATION_KINDS.nudge.content(
        { circleId: 'c1', circleName: 'Cell', from: bisi, ...extra },
        [bisi],
      ).body;
    expect(nudgeBody({ day: 3, reading: true })).toBe(
      'Cell · Day 3. Today’s reading is waiting.',
    );
    expect(nudgeBody({})).toBe('Cell. Your prayer time is waiting.');
    expect(
      NOTIFICATION_KINDS.gapCover.content({ circleId: 'c1', from: bisi }, [
        bisi,
      ]),
    ).toMatchObject({
      title: 'Bisi stood in the gap for you',
      body: 'Bisi prayed for you today. Your shared streak is safe.',
    });
    expect(
      NOTIFICATION_KINDS.invite.content(
        {
          from: { id: 'u2', name: 'Pastor Seun' },
          circleName: 'Lekki Youth cell',
          members: 9,
          challengeTitle: '21 Days of Prayer',
        },
        [],
      ),
    ).toMatchObject({
      title: 'Pastor Seun invited you',
      body: 'Join "Lekki Youth cell" · 9 members · 21 Days of Prayer',
      kind: 'invite',
      href: '/circles/join',
    });
    expect(
      NOTIFICATION_KINDS.newSermon.content(
        {
          sermonId: 'a-4A2-g0uk8',
          title: 'The Sure Mercies of David',
          preacher: 'Apostle Emmanuel Iren',
        },
        [],
      ),
    ).toEqual({
      title: 'New sermon: The Sure Mercies of David',
      body: 'Apostle Emmanuel Iren · Watch it today or save it for later.',
      icon: 'sermon',
      href: '/sermons/a-4A2-g0uk8',
    });
  });

  it('circle membership kinds (4.5): texts, links and switches', () => {
    const closed = NOTIFICATION_KINDS.circleDeleted;
    expect(
      closed.content({ circleName: 'Adeyemi family', from: bisi }, [bisi]),
    ).toMatchObject({
      title: 'Adeyemi family was closed',
      body: 'Bisi closed this circle. Your own streak and history are safe.',
      href: '/circles',
      avatar: { letter: 'B' },
    });
    // Sent after the circle is gone: no circle to check membership against.
    expect(closed.circleId({ circleName: 'x', from: bisi })).toBeNull();
    expect(closed.globalSwitch).toBe('notifyCircles');

    expect(
      NOTIFICATION_KINDS.memberJoined.content(
        { circleId: 'c1', circleName: 'Adeyemi family', from: bisi },
        [bisi],
      ),
    ).toMatchObject({
      title: 'Bisi joined Adeyemi family',
      href: '/circles/c1',
    });
    expect(NOTIFICATION_KINDS.memberRemoved.push).toBe(false);
    expect(
      NOTIFICATION_KINDS.memberRemoved.content({ circleName: 'Cell' }, [])
        .title,
    ).toBe('You’re no longer in Cell');
    expect(
      NOTIFICATION_KINDS.circleOwner.content(
        { circleId: 'c1', circleName: 'Cell' },
        [],
      ),
    ).toMatchObject({ title: 'You now look after Cell', href: '/circles/c1' });
  });

  it('staff circle actions (5.4): closed by the Lamba team, ownership handed over', () => {
    const closed = NOTIFICATION_KINDS.circleClosed;
    expect(closed.content({ circleName: 'Cell' }, [])).toEqual({
      title: 'Cell was closed',
      body: 'The Lamba team closed this circle. Your own streak and history are safe.',
      href: '/circles',
    });
    expect(closed.circleId({ circleName: 'Cell' })).toBeNull();
    expect(closed.push).toBe(true);
    expect(closed.globalSwitch).toBe('notifyCircles');
    expect(
      NOTIFICATION_KINDS.circleOwner.content(
        { circleId: 'c1', circleName: 'Cell', byStaff: true },
        [],
      ).body,
    ).toBe(
      'The Lamba team made you the owner. You can invite people and change the challenge.',
    );
  });

  it('staff transfer (Phase 5 review): the old owner is told who owns it now, never why', () => {
    const def = NOTIFICATION_KINDS.circleOwnerChanged;
    const params = { circleId: 'c1', circleName: 'Cell', newOwnerName: 'Bisi' };
    expect(def.content(params, [])).toEqual({
      title: 'Cell has a new owner',
      body: "The Lamba team made Bisi the owner. You're still in the circle.",
      href: '/circles/c1',
    });
    expect(def.circleId(params)).toBe('c1');
    expect(def.inbox && def.push).toBe(true);
    expect(def.globalSwitch).toBe('notifyCircles');
  });

  it('batches "prayed for your request" per request for 15 minutes', () => {
    const def = NOTIFICATION_KINDS.requestPrayed;
    const params = {
      circleId: 'c1',
      circleName: 'Adeyemi family',
      requestId: 'r1',
      from: bisi,
    };
    expect(def.batch?.key(params)).toBe('prayed:r1');
    expect(def.batch?.windowMs).toBe(15 * 60_000);
    expect(def.content(params, [bisi]).title).toBe(
      'Bisi prayed for your request',
    );
  });

  it('names "X and N others"', () => {
    expect(namesWithOthers([bisi])).toBe('Bisi');
    expect(namesWithOthers([bisi, { id: 'b', name: 'Tobi' }])).toBe(
      'Bisi and 1 other',
    );
    expect(
      namesWithOthers([bisi, { id: 'b', name: 'T' }, { id: 'c', name: 'U' }]),
    ).toBe('Bisi and 2 others');
  });

  it('gives a person the same avatar colour every time, from the app’s colours', () => {
    expect(avatarOf(bisi)).toEqual(avatarOf({ ...bisi, name: 'bisi' }));
    expect(AVATAR_COLORS).toContain(avatarOf(bisi).color);
  });

  it('word of the day (6.3): verse ref and text, reminders switch, push only, batched per day', () => {
    const def = NOTIFICATION_KINDS.wordOfTheDay;
    expect(def).toMatchObject({
      inbox: false,
      push: true,
      channel: 'reminders',
      globalSwitch: 'notifyDailyReminder',
      circleSwitch: null,
    });
    const params = {
      day: '2026-12-16',
      ref: 'Philippians 4:13',
      text: 'I can do all things through Christ which strengtheneth me.',
    };
    expect(def.content(params, [])).toEqual({
      title: 'Your word for today',
      body: 'Philippians 4:13 · “I can do all things through Christ which strengtheneth me.”',
      href: '/verse-of-the-day',
    });
    expect(def.batch?.key(params)).toBe('word:2026-12-16');
  });

  it('long verse text is cut on a word boundary', () => {
    const long =
      'Trust in the LORD with all thine heart; and lean not unto thine own understanding. In all thy ways acknowledge him, and he shall direct thy paths.';
    const short = shortVerseText(long);
    expect(short.length).toBeLessThanOrEqual(WORD_PUSH_TEXT_MAX + 1);
    expect(short.endsWith('…')).toBe(true);
    expect(long.startsWith(short.slice(0, -1))).toBe(true);
    expect(shortVerseText('  Jesus   wept. ')).toBe('Jesus wept.');
  });

  it('every kind with a push names a channel the app creates', () => {
    for (const def of Object.values(NOTIFICATION_KINDS)) {
      expect(['circles', 'reminders']).toContain(def.channel);
    }
  });
});

describe('skipReason (switches at send time)', () => {
  const member = {
    leftAt: null,
    circle: { deletedAt: null },
    notifyFinishes: true,
    notifyNudges: true,
    notifyEvening: false,
  };
  const tokens = ['ExponentPushToken[a]'];

  it('sends when everything is on; no Preferences row means on', () => {
    expect(
      skipReason(
        'notifyCircles',
        'notifyNudges',
        { circleId: 'c' },
        undefined,
        member,
        tokens,
      ),
    ).toBeNull();
  });

  it('skips when the global or circle switch is off, or the member left', () => {
    expect(
      skipReason(
        'notifyCircles',
        null,
        { circleId: null },
        { notifyCircles: false },
        undefined,
        tokens,
      ),
    ).toBe('SWITCHED_OFF');
    expect(
      skipReason(
        'notifyCircles',
        'notifyEvening',
        { circleId: 'c' },
        undefined,
        member,
        tokens,
      ),
    ).toBe('CIRCLE_SWITCHED_OFF');
    expect(
      skipReason(
        'notifyCircles',
        null,
        { circleId: 'c' },
        undefined,
        { ...member, leftAt: new Date() },
        tokens,
      ),
    ).toBe('NOT_A_MEMBER');
    expect(
      skipReason(
        'notifyCircles',
        null,
        { circleId: 'c' },
        undefined,
        undefined,
        tokens,
      ),
    ).toBe('NOT_A_MEMBER');
  });

  it('an invite (no switch) still needs a device', () => {
    expect(
      skipReason(
        null,
        null,
        { circleId: null },
        { notifyCircles: false },
        undefined,
        tokens,
      ),
    ).toBeNull();
    expect(
      skipReason(null, null, { circleId: null }, undefined, undefined, []),
    ).toBe('NO_DEVICE');
  });
});
