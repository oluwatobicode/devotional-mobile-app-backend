import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Track } from '../../generated/prisma/client';
import {
  challengeColumns,
  toChallenge,
  trackForKind,
} from './challenge.mapper';
import { challengeFileSchema } from './dto/challenge.dto';

const file = JSON.parse(
  readFileSync(join(__dirname, '../../../prisma/data/challenges.json'), 'utf8'),
) as unknown;

describe('challenges data file and mapper', () => {
  it('the data file holds the app’s 7 challenges and passes the schema', () => {
    expect(challengeFileSchema.parse(file)).toHaveLength(7);
  });

  it('a challenge stored and read back is the one in the file, field for field', () => {
    for (const [i, c] of challengeFileSchema.parse(file).entries()) {
      expect(toChallenge({ id: c.id, ...challengeColumns(c, i) })).toEqual(c);
    }
  });

  it('counts reading challenges from Bible and every other one (fasting too) from Prayer, as the app does', () => {
    expect(trackForKind('reading')).toBe(Track.BIBLE);
    expect(trackForKind('prayer')).toBe(Track.PRAYER);
    const byId = new Map(
      challengeFileSchema
        .parse(file)
        .map((c, i) => [c.id, challengeColumns(c, i).track]),
    );
    expect(byId.get('fasting-7')).toBe(Track.PRAYER);
    expect(byId.get('thanks-40')).toBe(Track.PRAYER);
    expect(byId.get('psalms-7')).toBe(Track.BIBLE);
  });

  it('refuses an unknown kind or a misspelt field', () => {
    const [first] = challengeFileSchema.parse(file);
    expect(
      challengeFileSchema.safeParse([{ ...first, kind: 'fasting' }]).success,
    ).toBe(false);
    expect(
      challengeFileSchema.safeParse([{ ...first, colour: 'x' }]).success,
    ).toBe(false);
  });
});
