import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guessTopic } from './topic-guesser';

const fixture = JSON.parse(
  readFileSync(
    join(__dirname, '../../../test/fixtures/sermon-titles.json'),
    'utf8',
  ),
) as { sermons: Array<{ id: string; title: string; topic: string }> };

/**
 * Sermons whose topic in the app's sermons.json was picked by hand rather than
 * by keyword. In production an admin sets these (`topicSource = ADMIN`).
 */
const HAND_PICKED: Record<string, string> = {
  KhthvtxcS5M: 'The Unseen Colonization → purity',
  F9hFEd3N_hs: 'The Original (Imago Dei) → purpose',
  uHVsiSLnoWk: 'The Ultimate Search → purpose',
  LTgq26b4YKc: 'Spiritual Soft Skills → purpose',
  cNndz5yjM8E: 'Jesus and Social Justice → purpose',
  'B9lehu-s8f4': 'Grace on Monday → purity',
  'KUE8-Rp_jng': 'Plug In → purpose',
  LO4lnKyCfTM: 'Heterodoxy → purity',
  ZaNv3OoIhqM: 'Comm-You-Nity → family',
  gc3wrIbwliw: 'Time and Chance → purpose',
  TdZ0QVRBrQw: 'Growing in the Love of Christ → faith',
  WWDlFiYpBOY: 'The God Who Blesses → finance',
  '8Gx1b1X_SN4': 'Ebenezer (Thanksgiving Service) → faith',
  hf1P6jnK2vY: 'Silence of God 1st Service → faith',
};
const isHandPicked = (id: string) => id in HAND_PICKED;

describe('guessTopic', () => {
  const keyworded = fixture.sermons.filter((s) => !isHandPicked(s.id));
  const picked = fixture.sermons.filter((s) => isHandPicked(s.id));

  it('the hand-picked list only names sermons in the fixture', () => {
    expect(picked).toHaveLength(Object.keys(HAND_PICKED).length);
  });

  it.each(keyworded.map((s) => [s.title, s.topic] as const))(
    'matches the app: %s → %s',
    (title, topic) => {
      expect(guessTopic(title)).toBe(topic);
    },
  );

  it('agrees with the app on at least 85% of the playlist', () => {
    const agree = fixture.sermons.filter(
      (s) => guessTopic(s.title) === s.topic,
    ).length;
    expect(agree / fixture.sermons.length).toBeGreaterThanOrEqual(0.85);
  });

  it('first matching topic wins, in the app’s order', () => {
    expect(guessTopic('The Economy of Faith')).toBe('finance');
    expect(guessTopic('The Family Altar')).toBe('family');
    expect(guessTopic('Pain, Purpose and Kingdom')).toBe('purpose');
    expect(guessTopic('The Grace of Giving')).toBe('finance');
  });

  it('matches whole words, not pieces of words', () => {
    expect(guessTopic('What Is Thanksgiving?')).toBe('faith');
    expect(guessTopic('The Workings of the Spirit')).toBe('faith');
    expect(guessTopic('Let the Watchmen Arise')).toBe('prayer');
    expect(guessTopic('How to Pray Daily')).toBe('prayer');
    expect(guessTopic('The Fear of God')).toBe('purity');
  });

  it('falls back to faith', () => {
    expect(guessTopic('Your Mountain')).toBe('faith');
    expect(guessTopic('')).toBe('faith');
  });
});
