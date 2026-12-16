import { createReportSchema } from './dto/report.dto';
import {
  encodeReportCursor,
  listReportsQuerySchema,
  moderationActionSchema,
} from './dto/admin-report.dto';
import {
  reasonOf,
  REPORT_NOTE_MAX,
  STATUS_FROM_API,
  STATUS_TO_API,
  TARGET_FROM_API,
  TARGET_TO_API,
} from './report-rules';

describe('report rules (block 5.5)', () => {
  const id = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

  it('maps target types and statuses both ways', () => {
    for (const [api, db] of Object.entries(TARGET_FROM_API)) {
      expect(TARGET_TO_API[db]).toBe(api);
    }
    for (const [api, db] of Object.entries(STATUS_FROM_API)) {
      expect(STATUS_TO_API[db]).toBe(api);
    }
  });

  it('reads unknown stored reasons as other', () => {
    expect(reasonOf('spam')).toBe('spam');
    expect(reasonOf('weird')).toBe('other');
  });

  describe('POST /v1/reports body', () => {
    it('defaults the reason, trims the note and drops an empty one', () => {
      expect(
        createReportSchema.parse({ targetType: 'circle', targetId: id }),
      ).toEqual({ targetType: 'circle', targetId: id, reason: 'other' });
      expect(
        createReportSchema.parse({
          targetType: 'user',
          targetId: id,
          note: '  rude  ',
          extra: 1,
        }),
      ).toEqual({
        targetType: 'user',
        targetId: id,
        reason: 'other',
        note: 'rude',
      });
      expect(
        createReportSchema.parse({
          targetType: 'user',
          targetId: id,
          note: ' ',
        }).note,
      ).toBeUndefined();
    });

    it('refuses unknown types and reasons, long notes and odd ids; messages never repeat the note', () => {
      const note = `secret words ${'x'.repeat(REPORT_NOTE_MAX)}`;
      for (const body of [
        { targetType: 'post', targetId: id },
        { targetType: 'circle', targetId: '../etc' },
        { targetType: 'circle', targetId: id, reason: 'mean' },
        { targetType: 'circle', targetId: id, note },
      ]) {
        const result = createReportSchema.safeParse(body);
        expect(result.success).toBe(false);
        expect(JSON.stringify(result.error?.issues)).not.toContain(
          'secret words',
        );
      }
    });
  });

  describe('staff list and actions', () => {
    it('list query: open by default, any case, a cursor that round-trips', () => {
      expect(listReportsQuerySchema.parse({})).toEqual({
        status: 'open',
        limit: 50,
      });
      expect(listReportsQuerySchema.parse({ status: 'DISMISSED' }).status).toBe(
        'dismissed',
      );
      const lastAt = new Date('2026-12-15T09:00:00.123Z');
      const cursor = encodeReportCursor({
        lastAt,
        targetType: 'TESTIMONY',
        targetId: id,
      });
      expect(listReportsQuerySchema.parse({ cursor }).cursor).toEqual({
        lastAt,
        targetType: 'TESTIMONY',
        targetId: id,
      });
      expect(listReportsQuerySchema.safeParse({ cursor: 'x' }).success).toBe(
        false,
      );
      expect(listReportsQuerySchema.safeParse({ limit: '101' }).success).toBe(
        false,
      );
    });

    it('action body: known actions, ids lower-cased', () => {
      expect(
        moderationActionSchema.parse({
          action: 'remove_member',
          circleId: id.toUpperCase(),
        }),
      ).toEqual({ action: 'remove_member', circleId: id });
      expect(moderationActionSchema.safeParse({ action: 'ban' }).success).toBe(
        false,
      );
      expect(
        moderationActionSchema.safeParse({ action: 'hide', userId: 'me' })
          .success,
      ).toBe(false);
    });
  });
});
