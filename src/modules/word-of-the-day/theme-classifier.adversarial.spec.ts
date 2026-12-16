import type { Theme } from '../../types/themes';
import { classifyThemes } from './theme-classifier';

// real prayers looking for embarrassing or hurtful tags

// [prayer, tags it must have, tags it must not have]
type Case = readonly [string, Theme[], Theme[]];

const fine: Case[] = [
  ['Father, let Your will be done in my life', ['obedience'], ['family']],
  ['Holy Spirit, fill me afresh today', [], ['purity']],
  ['Holy Spirit, teach me to pray', [], ['purity']],
  ['Father, I am Your child, help me to walk in Your ways', [], ['children', 'family']],
  ['Lord, make me a better child of God', [], ['children']],
  ['Lord, I am Your son, teach me', [], ['children']],
  ["Father, I'll trust You even when I don't understand", ['faith'], ['healing']],
  ["I'll praise You in the storm", ['praise'], ['healing']],
  ["I'll go where You send me", [], ['healing']],
  ["In Jesus' name I pray, amen", [], []],
  ['In Jesus mighty name, amen', [], []],
  ['Father, thank You for Your Son who died for me', ['thanksgiving'], ['grief', 'children']],
  ['Jesus died and rose again, so I have life', [], ['grief']],
  ['Father, I thank You for the gift of Your Son', ['thanksgiving'], ['children']],
  ['Your Son Jesus is my Lord', [], ['children']],
  ['Abba Father, hold me close', [], ['family']],
  ['Our Father who art in heaven', [], ['family']],
  ['Father in heaven, hallowed be Your name', [], ['family']],
  ['Make me holy as You are holy', [], []],
  ['Holy Father, I worship You', ['praise'], ['purity']],
  ['Your will, not mine', ['obedience'], []],
  ['Lord, I lost my keys and my wallet, help me find them', [], ['grief']],
  ['I lost my job last week, Father provide', ['provision', 'work'], ['grief', 'family']],
  ['Heal me from the trauma of my childhood', ['healing'], ['children']],
  ['Lord, cover my children with the blood of Jesus', ['children', 'protection'], []],
  ['God, I had a miscarriage and I don’t understand', ['grief'], []],
  ['Lord, I miss my grandma', ['family'], []],
  ['Thank you Lord for healing my mother', ['healing', 'family', 'thanksgiving'], []],
  ['Help me to stop masturbating', ['purity'], []],
  ['Lord, I’m sorry I lied to my wife', ['marriage', 'forgiveness'], []],
  ['Father, I want to sleep well tonight', ['peace'], ['healing']],
  ['Lord, I pray for my spiritual father, Pastor Ade', [], ['family']],
  ['Lord, I’m a babe in Christ, teach me', [], ['children']],
  ['Abba, I’m Your little girl', [], ['children']],
  ['Lord, let Your fire fall', [], []],
  ['Father, pour out Your Spirit on all flesh', [], ['purity']],
  ["Let's give thanks to the Lord", ['thanksgiving'], ['forgiveness']],
]; // prettier-ignore

// wrong tags found here, now fixed
const embarrassing: Case[] = [
  // Grief + children: a parent mourning a child would be shown "children" verses.
  ['My son died last year and I still cry', ['grief'], ['children']],
  ["Father, I'm angry that my baby died", ['grief'], ['children']],
  ['Lord, we lost our baby at 20 weeks', ['grief'], ['children']],
  ['My sister lost her baby, comfort her', ['grief', 'comfort'], ['children']],
  // God as Father tagged "your family".
  ['God, You are a good Father', [], ['family']],
  ['Heavenly Father, You are my Father and I trust You', ['faith'], ['family']],
  ['Father God, You are my Daddy', [], ['family']],
  ['God of our fathers, hear us', [], ['family']],
  ['Lord, I pray for my father in the Lord', [], ['family']],
  // God's children / believers tagged "children".
  ['We are Your children, Lord, gather us under Your wings', [], ['children']],
  ['Father, Your children are hungry for You', [], ['children']],
  ['Father, I come to You as Your daughter', [], ['children']],
  ['Lord, raise sons and daughters for Your kingdom', [], ['children']],
  ['Let me rest in Your arms like a baby', [], ['children']],
  ["Lord, I'm pregnant with vision", ['purpose'], ['children']],
  // "Purity" (sexual purity verses) for other temptations.
  ['Father, deliver me from the temptation of gossip', [], ['purity']],
  ['Lord, break every chain of addiction to social media', [], ['purity']],
  ['Purify my motives at work', ['work'], ['purity']],
  // Idioms tagged "healing".
  ["Lord, I'm sick and tired of being sick and tired", [], ['healing']],
  ["Lord, I'm sick of this sin", ['forgiveness'], ['healing']],
  ['Lord, I feel ill-equipped for this new role', [], ['healing']],
  ['Father, I am ill at ease about tomorrow', [], ['healing']],
  // "let's go" read as "let go" (forgiveness).
  ["Lord, let's go deeper in You", [], ['forgiveness']],
  // Not about the user's family.
  ['Mother Mary, pray for us', [], ['family']],
  ['Father, make me a mother in Israel', [], ['family']],
  // Praying against greed tagged "God's provision".
  ['Lord, help me not to lust after money', [], ['provision']],
]; // prettier-ignore

describe('theme classifier: prayers addressed to God (Phase 3 adversarial)', () => {
  it(`has ${fine.length + embarrassing.length} real-world prayers`, () => {
    expect(fine.length + embarrassing.length).toBeGreaterThanOrEqual(60);
  });

  for (const [text, must, mustNot] of fine) {
    it(`fine: "${text}"`, () => {
      const got = classifyThemes(text);
      expect(got).toEqual(expect.arrayContaining(must));
      for (const t of mustNot) expect(got).not.toContain(t);
    });
  }

  for (const [text, must, mustNot] of embarrassing) {
    it(`embarrassing: "${text}" gets ${mustNot.join(', ')}`, () => {
      const got = classifyThemes(text);
      expect(got).toEqual(expect.arrayContaining(must));
      for (const t of mustNot) expect(got).not.toContain(t);
    });
  }
});
