import {
  createCampaignSchema,
  scheduleCampaignSchema,
  updateCampaignSchema,
} from './admin-campaigns.dto';
import { StaffRole } from '../../../generated/prisma/enums';
import {
  audienceFromJson,
  audienceWhere,
  isAllowedCampaignLink,
  mayReleaseCampaign,
  notifyOnly,
  recipientPlan,
  type RecipientFacts,
} from './campaign-rules';
import { NOTIFICATION_KINDS } from '../../notifications/notification-kinds';
import type { CampaignAudience } from '../../../types/admin-campaigns.types';

const ok: RecipientFacts = {
  exists: true,
  suspended: false,
  staff: false,
  announcements: true,
  hasDevice: true,
};
const everyone: CampaignAudience = {
  segments: [],
  platforms: [],
  includeStaff: false,
  staffOnly: false,
};

describe('campaign rules', () => {
  it('allows only app screens as deep links', () => {
    for (const path of [
      '/',
      '/circles',
      '/library/sermons',
      '/settings/notifications',
      '/sermons/abc-123',
      '/sermons/series/faith_2026',
      '/bible/plans/john-21',
      '/bible/JHN/3',
      '/bible/1CO/13',
    ]) {
      expect([path, isAllowedCampaignLink(path)]).toEqual([path, true]);
    }
    for (const path of [
      '',
      'https://evil.example/x',
      '//evil.example',
      '/circles?x=1',
      '/circles#a',
      '/circles/',
      '/settings/delete-confirm',
      '/link/reset-password',
      '/sermons/a/b',
      '/bible/JHN/0',
      '/sermons/' + 'x'.repeat(81),
      'javascript:alert(1)',
    ]) {
      expect([path, isAllowedCampaignLink(path)]).toEqual([path, false]);
    }
  });

  it('maps channels to notify', () => {
    expect(notifyOnly('PUSH')).toBe('push');
    expect(notifyOnly('INBOX')).toBe('inbox');
    expect(notifyOnly('PUSH_AND_INBOX')).toBeUndefined();
  });

  it('decides per recipient: deleted, suspended, staff, opted out, no device', () => {
    expect(recipientPlan('PUSH', everyone, { ...ok, exists: false })).toEqual({
      skip: 'DELETED',
    });
    expect(
      recipientPlan('INBOX', everyone, { ...ok, suspended: true }),
    ).toEqual({ skip: 'SUSPENDED' });
    expect(recipientPlan('INBOX', everyone, { ...ok, staff: true })).toEqual({
      skip: 'STAFF',
    });
    expect(
      recipientPlan(
        'INBOX',
        { ...everyone, includeStaff: true },
        { ...ok, staff: true },
      ),
    ).toEqual({ only: 'inbox' });
    expect(
      recipientPlan('PUSH_AND_INBOX', everyone, {
        ...ok,
        announcements: false,
      }),
    ).toEqual({ skip: 'OPTED_OUT' });
    expect(
      recipientPlan('PUSH', everyone, { ...ok, hasDevice: false }),
    ).toEqual({ skip: 'NO_DEVICE' });
    expect(
      recipientPlan('PUSH_AND_INBOX', everyone, { ...ok, hasDevice: false }),
    ).toEqual({ only: 'inbox' });
    expect(
      recipientPlan('INBOX', everyone, { ...ok, hasDevice: false }),
    ).toEqual({ only: 'inbox' });
    expect(recipientPlan('PUSH_AND_INBOX', everyone, ok)).toEqual({
      only: undefined,
    });
    expect(recipientPlan('PUSH', everyone, ok)).toEqual({ only: 'push' });
  });

  it('a staff-only audience (test sends): staff only, and who may release it', () => {
    const staffOnly = { ...everyone, staffOnly: true };
    expect(recipientPlan('INBOX', staffOnly, { ...ok, staff: true })).toEqual({
      only: 'inbox',
    });
    // No longer staff by the time their turn comes.
    expect(recipientPlan('INBOX', staffOnly, ok)).toEqual({
      skip: 'NOT_STAFF',
    });
    // Staff still respect their own switch.
    expect(
      recipientPlan('INBOX', staffOnly, {
        ...ok,
        staff: true,
        announcements: false,
      }),
    ).toEqual({ skip: 'OPTED_OUT' });

    // SQL: staff only, never the "no staff" filter.
    const sql = (a: CampaignAudience) => audienceWhere(a).sql;
    expect(sql(staffOnly)).toContain('"staffRole" IS NOT NULL');
    expect(sql(staffOnly)).not.toContain('"staffRole" IS NULL');
    expect(sql(everyone)).toContain('"staffRole" IS NULL');

    expect(mayReleaseCampaign(StaffRole.SUPER_ADMIN, everyone)).toBe(true);
    expect(mayReleaseCampaign(StaffRole.SUPER_ADMIN, staffOnly)).toBe(true);
    expect(mayReleaseCampaign(StaffRole.CONTENT_EDITOR, staffOnly)).toBe(true);
    expect(mayReleaseCampaign(StaffRole.CONTENT_EDITOR, everyone)).toBe(false);
    expect(
      mayReleaseCampaign(StaffRole.CONTENT_EDITOR, {
        ...everyone,
        includeStaff: true,
      }),
    ).toBe(false);
    expect(mayReleaseCampaign(StaffRole.MODERATOR, staffOnly)).toBe(false);
  });

  it('reads a stored audience defensively', () => {
    expect(audienceFromJson(null)).toEqual(everyone);
    expect(
      audienceFromJson({
        segments: ['INACTIVE', 'INACTIVE', 'nope', 3],
        platforms: ['IOS', 'WINDOWS'],
        includeStaff: 'yes',
      }),
    ).toEqual({
      segments: ['INACTIVE'],
      platforms: ['IOS'],
      includeStaff: false,
      staffOnly: false,
    });
    expect(audienceFromJson({ staffOnly: true }).staffOnly).toBe(true);
  });

  it('validates a draft', () => {
    const good = createCampaignSchema.safeParse({
      title: '  Advent starts Sunday ',
      body: 'Join the 21 days of prayer.\nSee you there.',
      channel: 'PUSH_AND_INBOX',
      deepLink: '/circles/challenges',
      audience: { segments: ['INACTIVE', 'LAPSED'] },
    });
    expect(good.success && good.data).toEqual({
      title: 'Advent starts Sunday',
      body: 'Join the 21 days of prayer.\nSee you there.',
      channel: 'PUSH_AND_INBOX',
      deepLink: '/circles/challenges',
      audience: {
        segments: ['INACTIVE', 'LAPSED'],
        platforms: [],
        includeStaff: false,
        staffOnly: false,
      },
    });
    const bad = (body: object) =>
      createCampaignSchema.safeParse({
        title: 'Hi',
        body: 'There',
        channel: 'PUSH',
        ...body,
      }).success;
    expect(bad({})).toBe(true);
    expect(bad({ channel: 'EMAIL' })).toBe(false);
    expect(bad({ title: 'two\nlines' })).toBe(false);
    expect(bad({ title: 'x'.repeat(66) })).toBe(false);
    expect(bad({ body: 'x'.repeat(241) })).toBe(false);
    expect(bad({ body: 'bell\u0007' })).toBe(false);
    expect(bad({ deepLink: 'https://example.com' })).toBe(false);
    expect(bad({ audience: { segments: ['ALL'] } })).toBe(false);
    expect(bad({ audience: { platforms: ['WEB'] } })).toBe(false);
    expect(bad({ audience: { extra: 1 } })).toBe(false);
    expect(bad({ extra: 1 })).toBe(false);

    expect(updateCampaignSchema.safeParse({}).success).toBe(false);
    expect(updateCampaignSchema.safeParse({ deepLink: null }).success).toBe(
      true,
    );
    expect(
      scheduleCampaignSchema.safeParse({ at: '2026-12-24T09:00:00+01:00' })
        .success,
    ).toBe(true);
    expect(scheduleCampaignSchema.safeParse({ at: 'tomorrow' }).success).toBe(
      false,
    );
  });

  it('the campaign kind carries the staff text, respects News from Lamba, and batches per campaign', () => {
    const def = NOTIFICATION_KINDS.campaign;
    const params = {
      campaignId: 'c1',
      title: 'Advent',
      body: 'Starts Sunday',
      href: '/',
    };
    expect(def.content(params, [])).toEqual({
      title: 'Advent',
      body: 'Starts Sunday',
      href: '/',
    });
    expect(def.globalSwitch).toBe('notifyAnnouncements');
    expect(def.batch?.key(params)).toBe('campaign:c1');
  });
});
