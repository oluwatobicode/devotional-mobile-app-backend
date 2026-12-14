import { TOPIC, type TopicId } from '../../types/sermon.types';

const RULES: ReadonlyArray<readonly [TopicId, RegExp]> = [
  [
    TOPIC.FINANCE,
    /\b(GIVING|RICHES|WEALTH|MONEY|BROKE|MAMMON|DILIGENCE|ECONOMY)\b/,
  ],
  [TOPIC.FAMILY, /\b(FAMILY|FAMILIES|LOVE|SPOUSES?|CLEAVE)\b/],
  [TOPIC.PRAYER, /\b(PRAY\w*|WATCHM[AE]N|ALTARS?|PETITIONS?)\b/],
  [TOPIC.PURITY, /\b(SEPARATION|FEAR OF GOD|OBEY\w*|SALT)\b/],
  [
    TOPIC.PURPOSE,
    /\b(PURPOSES?|PILGRIMS?|COMPASS|GENERATIONS?|WORK|SERVICE)\b/,
  ],
  [
    TOPIC.FAITH,
    /\b(FAITH|MIRACLES?|SPIRIT\w*|WORD|GRACE|JESUS|HEAL\w*|KINGDOM)\b/,
  ],
];

export const DEFAULT_TOPIC: TopicId = TOPIC.FAITH;

export function guessTopic(title: string): TopicId {
  const upper = title.toUpperCase();
  for (const [topic, pattern] of RULES) {
    if (pattern.test(upper)) return topic;
  }
  return DEFAULT_TOPIC;
}
