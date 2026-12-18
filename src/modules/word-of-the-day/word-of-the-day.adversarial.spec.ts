import { localToday } from '../../common/utils/dates';
import { shortVerseText } from '../notifications/notification-kinds';
import {
  inLocalHourOrSkipped,
  localTimeToUtc,
  zonesDueAtHour,
} from './morning-time';
import { pickSeed, seededUnit, sharedListPick } from './picker';
import { WORD_LOCAL_HOUR, WORD_PUSH_HOUR } from './word-morning.service';

// Phase 6 test agent: every zone, odd offsets and hostile push text

jest.setTimeout(60_000);

const HOUR = 3_600_000;
const ZONES = Intl.supportedValuesOf('timeZone');

const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    s,
  );

// local days of 2027 on which the :01 hourly run never finds the zone due
function missedDays(zone: string): string[] {
  const due = new Set<string>();
  const start = Date.UTC(2026, 11, 31, 0, 1);
  for (let h = 0; h < 368 * 24; h++) {
    const now = new Date(start + h * HOUR);
    if (inLocalHourOrSkipped(zone, now, WORD_LOCAL_HOUR)) {
      due.add(localToday(zone, now));
    }
  }
  const missed: string[] = [];
  for (let d = 0; d < 365; d++) {
    const day = new Date(Date.UTC(2027, 0, 1 + d)).toISOString().slice(0, 10);
    if (!due.has(day)) missed.push(day);
  }
  return missed;
}

describe('morning job hours (adversarial)', () => {
  it('UTC+14, UTC-12, :30 and :45 zones are each due on every local day of 2027', () => {
    for (const zone of [
      'Pacific/Kiritimati',
      'Etc/GMT+12',
      'Asia/Kolkata',
      'Asia/Kathmandu',
      'Pacific/Chatham',
      'Australia/Eucla',
      'Asia/Tehran',
      'America/St_Johns',
      'Australia/Lord_Howe',
      'America/Santiago',
      'Europe/Dublin',
    ]) {
      expect({ zone, missed: missedDays(zone) }).toEqual({ zone, missed: [] });
    }
  });

  it('Fixed: every IANA zone is due on every local day of 2027 (incl. Antarctica/Troll, 01:00→03:00)', () => {
    const misses = ZONES.map((zone) => ({ zone, missed: missedDays(zone) }))
      .filter((z) => z.missed.length)
      .map((z) => `${z.zone}: ${z.missed.join(', ')}`);
    expect(misses).toEqual([]);
  });

  it('07:00 push lands at 07:00 local in odd zones, on DST days too', () => {
    const cases: [string, string][] = [
      ['Pacific/Kiritimati', '2026-12-16'],
      ['Etc/GMT+12', '2026-12-16'],
      ['Australia/Eucla', '2026-12-16'],
      ['Pacific/Chatham', '2027-04-04'],
      ['Australia/Lord_Howe', '2027-10-03'],
      ['America/New_York', '2027-03-14'],
      ['America/New_York', '2027-11-07'],
      ['Europe/London', '2027-03-28'],
      ['Europe/London', '2027-10-31'],
    ];
    for (const [zone, day] of cases) {
      const at = localTimeToUtc(day, WORD_PUSH_HOUR, zone);
      const wall = new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(at);
      expect({ zone, wall }).toEqual({ zone, wall: `${day}, 07:00` });
    }
  });

  it('stored zones in odd spellings: lower case, Etc aliases, links', () => {
    const at = new Date('2026-12-16T14:01:00Z');
    // 02:01 on the 17th in Kiritimati (UTC+14)
    expect(
      zonesDueAtHour(
        ['pacific/kiritimati'],
        new Date('2026-12-16T12:01:00Z'),
        2,
      ),
    ).toEqual(['pacific/kiritimati']);
    // 02:01 in UTC-12 is 14:01 UTC
    expect(zonesDueAtHour(['Etc/GMT+12', 'etc/gmt+12'], at, 2)).toEqual([
      'Etc/GMT+12',
      'etc/gmt+12',
    ]);
    // an empty or junk zone reads as Lagos (UTC+1)
    expect(
      zonesDueAtHour(
        ['', '   ', 'Mars/Olympus', '../../etc'],
        new Date('2026-12-16T01:01:00Z'),
        2,
      ),
    ).toHaveLength(4);
  });
});

describe('determinism (adversarial)', () => {
  it('the seed is stable and differs per user and day', () => {
    expect(seededUnit(pickSeed('u1', '2026-12-16'))).toBe(
      seededUnit(pickSeed('u1', '2026-12-16')),
    );
    expect(seededUnit(pickSeed('u1', '2026-12-16'))).not.toBe(
      seededUnit(pickSeed('u1', '2026-12-17')),
    );
  });

  it('the shared list ignores the order verses are loaded in', () => {
    const verses = Array.from({ length: 30 }, (_, i) => ({
      id: `PSA.${i + 1}.1`,
      seasons: [] as string[],
    }));
    const reversed = [...verses].reverse();
    for (let d = 0; d < 40; d++) {
      const day = new Date(Date.UTC(2026, 11, 1 + d))
        .toISOString()
        .slice(0, 10);
      expect(sharedListPick(verses, day, null)?.id).toBe(
        sharedListPick(reversed, day, null)?.id,
      );
    }
  });

  it('one approved verse: everyone gets it every day', () => {
    const only = [{ id: 'JHN.11.35', seasons: [] as string[] }];
    expect(sharedListPick(only, '1970-01-01', null)?.id).toBe('JHN.11.35');
    expect(sharedListPick(only, '2026-12-25', 'advent')?.id).toBe('JHN.11.35');
  });
});

describe('push text (adversarial)', () => {
  it('long text is cut to at most 111 characters', () => {
    const out = shortVerseText('And '.repeat(200));
    expect(out.length).toBeLessThanOrEqual(111);
    expect(out.endsWith('…')).toBe(true);
  });

  it('RTL text is cut cleanly', () => {
    const out = shortVerseText('בְּרֵאשִׁית בָּרָא אֱלֹהִים '.repeat(20));
    expect(out.length).toBeLessThanOrEqual(111);
    expect(hasLoneSurrogate(out)).toBe(false);
  });

  it('Fixed: text with astral characters (emoji) and no spaces is never cut mid-character', () => {
    const out = shortVerseText('a' + '🙏'.repeat(100));
    expect(hasLoneSurrogate(out)).toBe(false);
  });
});
