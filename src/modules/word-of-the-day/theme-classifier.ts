import { THEME_IDS, type Theme } from '../../types/themes';

/**
 * Prayer point text -> themes (docs/backend.md §12.3), by keyword list.
 *
 * Runs once in memory when a point is saved; only the returned tags are
 * stored. PRIVACY: this module must never log, store or send `text` anywhere.
 *
 * How matching works:
 * - Text is lowercased, accents are dropped, `'s` and apostrophes are removed
 *   ("God's" -> "god", "can't" -> "cant", "I'm" -> "im"), and everything that
 *   isn't a letter or digit splits words ("in-law" -> "in law").
 * - Keywords match whole words only, so "rent" never fires inside "parents"
 *   and "work" never fires inside "network" or "homework".
 * - A trailing `*` is a stem: "heal*" matches heal, healing, healed and also
 *   health/healthy (on purpose: the app's verse suggester treats "health" as
 *   healing). Stems were picked so they don't reach unrelated words; where a
 *   stem would ("path*" -> "pathetic"), the forms are listed instead.
 * - A keyword with spaces is a phrase: each word must follow the previous one.
 * - Negation isn't understood: "no more fear" still tags `anxiety`, which is
 *   fine because the person is still praying about it.
 * - `NOT_THIS_THEME` lists phrases (same syntax) where a theme's keyword means
 *   something else: "sick and tired" isn't healing, "Your children" (God's)
 *   isn't the user's children, "God of our fathers" isn't family. A keyword
 *   match for that theme that overlaps such a phrase is ignored; other themes
 *   still match those words.
 *
 * Words shared with the app's suggester (lamb-app/src/data/verse-suggestions.json)
 * are kept so the two agree on what a prayer point is about.
 */
/** "lost my dad", "lost her husband", ...: losing a person, not a job or keys. */
const PEOPLE = [
  'mum',
  'mom',
  'mother',
  'dad',
  'father',
  'husband',
  'wife',
  'son',
  'daughter',
  'baby',
  'child',
  'brother',
  'sister',
  'friend',
  'grand*',
  'uncle',
  'aunt*',
  'cousin',
  'loved one*',
];
const LOST_SOMEONE = ['my', 'her', 'his', 'our', 'their', 'a'].flatMap(
  (whose) => PEOPLE.map((who) => `lost ${whose} ${who}`),
);

/**
 * "my dad died", "her baby died". Not plain "died": "Jesus died for me" isn't grief. Not
 * "son died" either: "Your Son died for my sins" is the usual prayer; "my son died" is listed
 * with its owner.
 */
const SOMEONE_DIED = [
  ...PEOPLE.filter((who) => who !== 'son').map((who) => `${who} died`),
  ...['my', 'our', 'her', 'his', 'their'].map((whose) => `${whose} son died`),
];
/** A child who died or was lost: grief, never "children" (a bereaved parent). */
const KIDS = [
  'son',
  'sons',
  'daughter*',
  'baby',
  'babies',
  'child',
  'children',
  'kid',
  'kids',
];
const CHILD_LOST = [
  ...KIDS.map((kid) => `${kid} died`),
  ...['my', 'our', 'her', 'his', 'their', 'a'].flatMap((whose) =>
    KIDS.map((kid) => `lost ${whose} ${kid}`),
  ),
];

/** "temptation to gossip", "addicted to social media": not sexual purity. */
const NOT_SEXUAL = [
  'gossip*', 'lie', 'lies', 'lying', 'steal*', 'anger', 'angry', 'gambl*', 'betting',
  'drink*', 'alcohol', 'drug*', 'smok*', 'cigarette*', 'envy', 'jealous*', 'pride', 'greed*',
  'overeat*', 'food', 'sugar', 'spend*', 'shopping', 'worry', 'complain*', 'compar*', 'quit',
  'give up', 'social media', 'my phone', 'phone*', 'internet', 'game*', 'gaming', 'video game*',
  'tiktok', 'instagram', 'twitter', 'facebook', 'netflix', 'coffee', 'caffeine', 'money',
  'power', 'wealth', 'riches', 'fame',
]; // prettier-ignore
const TEMPTATION_NOT_SEXUAL = NOT_SEXUAL.flatMap((what) => [
  `temptation of ${what}`, `temptation to ${what}`, `temptations of ${what}`,
  `tempted to ${what}`, `tempt me to ${what}`, `${what} temptation*`,
  `addict* to ${what}`, `${what} addict*`, `lust after ${what}`, `lust for ${what}`,
]); // prettier-ignore

/**
 * Phrases where a theme's keyword means something else (see the module comment). A keyword
 * match for the theme that overlaps one of these is ignored.
 */
const NOT_THIS_THEME: Partial<Record<Theme, readonly string[]>> = {
  // God as Father; spiritual fathers and mothers; Mary.
  family: [
    'you are a good father', 'youre a good father', 'you are my father', 'youre my father',
    'you are our father', 'you are a father', 'you are my daddy', 'youre my daddy',
    'you are my dad', 'heavenly father', 'father god', 'god the father', 'god my father',
    'god our father', 'daddy god', 'abba daddy', 'my father in heaven', 'father in the lord',
    'fathers in the lord', 'father in the faith', 'fathers in the faith', 'father in israel',
    'god of our fathers', 'god of my fathers', 'god of my father', 'god of his fathers',
    'father of many nations', 'father of nations', 'mother mary', 'mary mother',
    'mother of god', 'mother of jesus', 'mother of our lord', 'blessed mother', 'holy mother',
    'mother church', 'mother earth', 'mother in israel', 'mothers in israel',
    'mother in zion', 'mother in the lord', 'mother in the faith', 'mother of many nations',
    'mother of nations',
  ], // prettier-ignore
  // God's children (the believer), "like a baby", spiritual pregnancy, a bereaved parent.
  children: [
    'your child', 'your children', 'your son', 'your sons', 'your daughter',
    'your daughters', 'thy children', 'his children', 'god children', 'children of god',
    'gods children', 'child of god', 'son of god', 'sons of god', 'daughter of god',
    'daughters of god', 'daughter of the king', 'daughter of zion', 'daughters of zion',
    'children of israel', 'children of abraham', 'children of light',
    'children of the most high', 'sons and daughters for your', 'sons and daughters for the',
    'sons and daughters for you', 'sons and daughters of the kingdom',
    'sons and daughters of god', 'sons and daughters of zion', 'like a baby', 'as a baby',
    'like a child', 'as a child', 'like a little child', 'as a little child',
    'like little children', 'like children', 'babe in christ', 'babes in christ',
    'pregnant with vision', 'pregnant with a vision', 'pregnant with purpose',
    'pregnant with destiny', 'pregnant with dream*', 'pregnant with a dream',
    'pregnant with idea*', 'pregnant with greatness', 'pregnant with promise*',
    'pregnant with possibilit*', 'spiritually pregnant', ...CHILD_LOST,
  ], // prettier-ignore
  // Other temptations, motives and greed: not sexual purity.
  purity: [
    ...TEMPTATION_NOT_SEXUAL, 'purify my motive*', 'purify our motive*', 'pure motive*',
    'purity of motive*', 'purity of my motive*', 'purify my intention*', 'pure intention*',
    'purity of intention*',
  ], // prettier-ignore
  // Idioms that aren't about health.
  healing: [
    'sick and tired', 'sick n tired', 'sick of', 'sick to death', 'ill equipped',
    'ill prepared', 'ill at ease', 'ill advised', 'ill treated', 'ill will', 'ill feeling*',
    'ill gotten', 'ill fated', 'ill timed', 'ill suited', 'ill informed', 'ill mannered',
    'ill tempered', 'speak ill', 'spoke ill', 'speaking ill', 'think ill', 'wish ill',
  ], // prettier-ignore
  // Praying against greed isn't praying for provision.
  provision: [
    'lust after money', 'lust for money', 'lusting after money', 'love of money',
    'love money', 'loving money', 'greed for money', 'greedy for money', 'chase money',
    'chasing money', 'chasing after money', 'worship money', 'worshipping money',
    'covet money', 'coveting money', 'money is not my god',
  ], // prettier-ignore
};

/**
 * "my son", "our child": a person's own children. Plain "son" and "child" are mostly about God
 * ("in the name of Your Son", "I am Your child", "a child of God").
 */
const OWN_CHILD = ['my', 'our', 'her', 'their'].flatMap((whose) =>
  ['son', 'sons', 'child'].map((who) => `${whose} ${who}`),
);

const KEYWORDS: Readonly<Record<Theme, readonly string[]>> = {
  anxiety: [
    // app: anxious, anxiety, worry, fear, afraid
    'anxious*',
    'anxiety',
    'anxieties',
    'anxeity',
    'worr*',
    'fear',
    'fears',
    'feared',
    'fearing',
    'fearful',
    'afraid',
    'scared',
    'panic*',
    'nervous*',
    'stress*',
    'overthink*',
    'tension',
    'uneasy',
    'unsettled',
    'restless*',
    'troubled',
    'wahala',
    'cant sleep',
    'cannot sleep',
    'sleepless*',
    'insomnia',
  ],
  peace: [
    // app: peace
    'peace*',
    'calm*',
    'tranquil*',
    'rest of mind',
    'settled',
    'sound sleep',
    'sleep well',
    'quiet mind',
    'still my heart',
  ],
  provision: [
    // app: money, provision, finance, rent, bills, needs ("needs" only in phrases)
    'money',
    'provision*',
    'provid*',
    'financ*',
    'finacial*',
    'rent',
    'rents',
    'bill',
    'bills',
    'my needs',
    'our needs',
    'every need',
    'needs met',
    'school fees',
    'fees',
    'debt*',
    'loan*',
    'salar*',
    'income',
    'funds',
    'funding',
    'cash',
    'sapa',
    'kudi',
    'lack',
    'im broke',
    'am broke',
    'so broke',
    'financial breakthrough',
    // "favour" is common Nigerian phrasing for God's provision; exact words so "favourite" doesn't match
    'favour',
    'favours',
    'favoured',
    'favor',
    'favors',
    'favored',
    'daily bread',
    'food on the table',
    'afford',
    'sponsor*',
    'scholarship*',
    'supply',
    'abundance',
  ],
  work: [
    // app: job, work, career, business
    'work',
    'works',
    'working',
    'worked',
    'workplace',
    'job',
    'jobs',
    'jobless',
    'career*',
    'business*',
    'office',
    'boss',
    'my oga',
    'employ*',
    'unemploy*',
    'promot*',
    'interview*',
    'contract',
    'contracts',
    'colleague*',
    'coworker*',
    'client*',
    'customer*',
    'hustl*',
    'my shop',
    'my market',
    'sales',
    'appraisal',
    'startup',
  ],
  healing: [
    // app: health, sick, heal, healing, pain
    'heal*',
    'helth',
    'sick*',
    'ill',
    'illness*',
    'diseas*',
    'pain',
    'pains',
    'painful',
    'hospital*',
    'doctor*',
    'diagnos*',
    'surgery',
    'cancer',
    'tumor*',
    'tumour*',
    'fever',
    'malaria',
    'typhoid',
    'infection*',
    'ulcer',
    'diabetes',
    'blood pressure',
    'hypertension',
    'medical',
    'treatment',
    'symptom*',
    'injur*',
    'covid',
    'heart attack',
    'stroke',
    'speedy recovery',
    'full recovery',
    'body no well',
  ],
  strength: [
    // app: strength, tired, weak, weary
    'strength*',
    'strong',
    'stronger',
    'strongest',
    'tired',
    'weak*',
    'weary',
    'weariness',
    'exhaust*',
    'burnout',
    'burnt out',
    'burned out',
    'fatigu*',
    'endure',
    'endurance',
    'stamina',
    'cant go on',
    'cannot go on',
  ],
  waiting: [
    'wait',
    'waits',
    'waited',
    'waiting',
    'patience',
    'patiently',
    'delay*',
    'how long',
    'so long',
    'long time',
    'tarry',
    'due season',
    'due time',
    'god time',
    'gods time',
    'right time',
    'timing',
  ],
  guidance: [
    // app: guidance, direction, path, plans, future
    'guid*',
    'direction*',
    'direct me',
    'direct my',
    'path',
    'paths',
    'pathway*',
    'plan',
    'plans',
    'future',
    'decision*',
    'decide',
    'lead me',
    'next step*',
    'which way',
    'choice*',
    'choose',
    'confus*',
    'unsure',
    'clarity',
    'relocat*',
    'japa',
    'visa',
  ],
  family: [
    // app: family, home, parents
    'family',
    'families',
    'familly',
    'home',
    'homes',
    'household*',
    'parent*',
    'mother*',
    'mum',
    'mom',
    'mummy',
    'mommy',
    // Not plain "father": prayers open with "Father, ..." to God.
    'my father',
    'her father',
    'his father',
    'our fathers',
    'a father',
    'good father',
    'better father',
    'dad',
    'daddy',
    'sibling*',
    'brother',
    'brothers',
    'sister',
    'sisters',
    'relative*',
    'in law',
    'in laws',
    'inlaw*',
    'uncle*',
    'aunt*',
    'grandma*',
    'grandpa*',
    'grandmother*',
    'grandfather*',
    'grandparent*',
    'cousin*',
  ],
  marriage: [
    // app: marriage
    'marriage*',
    'marrige',
    'mariage',
    'marry',
    'married',
    'marrying',
    'marital',
    'husband*',
    'wife',
    'wives',
    'spous*',
    'wedding*',
    'fiance*',
    'courtship',
    'life partner',
    'future partner',
    'settle down',
    'divorc*',
    'iyawo',
  ],
  children: [
    // app: children
    ...OWN_CHILD,
    'unborn child',
    'children',
    'childrens',
    'childbirth',
    'kid',
    'kids',
    'daughter*',
    'baby',
    'babies',
    'toddler*',
    'teen*',
    'pregnan*',
    'conceiv*',
    'conception',
    'fertil*',
    'infertil*',
    'barren*',
    'fruit of the womb',
    'safe delivery',
    'pikin',
    'pickin',
    'get belle',
    'carry belle',
  ],
  friendship: [
    'friend*',
    'bestie*',
    'bff',
    'padi',
    'paddy',
    'companion*',
    'lonely',
    'loneliness',
    'relationships',
  ],
  forgiveness: [
    'forgiv*',
    'unforgiv*',
    'forgave',
    'sorry',
    'repent*',
    'mercy',
    'merciful',
    'pardon',
    'sin',
    'sins',
    'sinned',
    'sinful',
    'sinning',
    'guilt*',
    'bitter*',
    'grudg*',
    'resent*',
    'offend*',
    'offence',
    'offense',
    'reconcil*',
    'let go',
  ],
  purity: [
    'pure',
    'purity',
    'purif*',
    // Not plain "holy": "Holy Spirit", "holy name".
    'holiness',
    'be holy',
    'live holy',
    'holy life',
    'holy living',
    'clean heart',
    'lust*',
    'porn*',
    'masturbat*',
    'sexual*',
    'fornicat*',
    'immoral*',
    'tempt*',
    'addict*',
    'sanctif*',
    'chastity',
    'abstinen*',
    'celiba*',
  ],
  faith: [
    'faith*',
    'believe',
    'believing',
    'belief',
    'unbelief',
    'trust*',
    'doubt*',
    'mustard seed',
  ],
  courage: [
    'courag*',
    'brave*',
    'bold*',
    'confiden*',
    'fearless*',
    'timid*',
    'intimidat*',
    'stage fright',
    'speak up',
    'step out',
  ],
  grief: [
    'grief',
    'griev*',
    'mourn*',
    'bereav*',
    'widow*',
    'funeral*',
    'burial',
    ...SOMEONE_DIED,
    'passed away',
    'passed on',
    'my late',
    'miscarr*',
    'rest in peace',
    ...LOST_SOMEONE,
  ],
  comfort: [
    'comfort*',
    'console',
    'consoled',
    'consolation',
    'heartbreak*',
    'heartbroken',
    'brokenhearted',
    'broken heart*',
    'sad',
    'sadness',
    'sorrow*',
    'tears',
    'crying',
    'weep*',
    'depress*',
    'lonely',
    'loneliness',
    'hurt*',
    'wounded',
    'downcast',
    'unhappy',
  ],
  thanksgiving: [
    'thank*',
    'grateful*',
    'gratitude',
    'appreciat*',
    'testimon*',
    'testify',
    'answered prayer*',
    'god did it',
    'god don do',
    'tank god',
    'tank you',
    'nagode',
    'daalu',
  ],
  praise: [
    'prais*',
    'worship*',
    'glorif*',
    'glory',
    'magnif*',
    'exalt*',
    'adore',
    'adoration',
    'hallelujah',
    'halleluyah',
    'alleluia',
    'hosanna',
    'bless the lord',
    'bless your name',
    'bless his name',
    'god is good',
  ],
  purpose: [
    'purpose*',
    'calling',
    'called to',
    'destiny',
    'destinies',
    'destined',
    'vision',
    'potential',
    'meaning of my life',
    'why i am here',
    'my assignment',
  ],
  wisdom: [
    // app: wisdom, decision (and the exam group: exam, study)
    'wisdom',
    'wisdon',
    'wise',
    'wisely',
    'understanding',
    'discern*',
    'insight*',
    'knowledge',
    'decision*',
    'right choice*',
    'judgement',
    'judgment',
    'exam',
    'exams',
    'examination*',
    'study',
    'studies',
    'studying',
    'jamb',
    'waec',
    'neco',
  ],
  protection: [
    'protect*',
    'safe',
    'safety',
    'safely',
    'journey mercies',
    'journey mercy',
    'travel*',
    'accident*',
    'robber*',
    'kidnap*',
    'attack*',
    'enemy',
    'enemies',
    'evil',
    'witch*',
    'wizard*',
    'village people',
    'arrow*',
    'danger*',
    'harm',
    'shield',
    'hedge',
    'cover me',
    'cover us',
    'cover my',
    'blood of jesus',
    'guard*',
    'secur*',
    'insecur*',
    'bandit*',
    'untimely death',
    'premature death',
    'sudden death',
    'demon*',
    'deliverance',
    'nightmare*',
    'bad dream*',
  ],
  restoration: [
    'restor*',
    'recover*',
    'rebuil*',
    'renew*',
    'reviv*',
    'second chance',
    'start again',
    'start over',
    'fresh start',
    'back on track',
    'backslid*',
    'lost years',
    'wasted years',
    'locust*',
    'repair*',
    'mend',
    'mended',
    'mending',
    'broken',
    'reconcil*',
  ],
  love: [
    'love',
    'loves',
    'feel loved',
    'am loved',
    'be loved',
    'loving',
    'lovingly',
    'beloved',
    'unloved',
    'compassion*',
    'kindness',
    'affection*',
  ],
  obedience: [
    'obey*',
    'obedien*',
    'disobe*',
    'submit*',
    'submission',
    'surrender*',
    'your will',
    'his will',
    'will of god',
    'commandment*',
    'disciplin*',
    'consisten*',
    'stubborn*',
    'rebel*',
    'walk with god',
    'walk with you',
  ],
  hope: [
    'hope*',
    'breakthrough',
    'breakthroughs',
    'despair*',
    'discourag*',
    'give up',
    'giving up',
    'gave up',
    'expectation*',
    'better days',
    'brighter',
    'optimis*',
  ],
  joy: [
    'joy*',
    'rejoic*',
    'glad*',
    'happy',
    'happiness',
    'celebrat*',
    'laugh*',
    'smil*',
    'delight*',
    'merry',
  ],
};

/** One compiled keyword: its words (stems flagged) and the theme it tags. */
type Pattern = {
  theme: number;
  words: readonly { text: string; stem: boolean }[];
};

/** Keywords indexed by their first word (exact) or its stem, for one pass over the text. */
class PatternIndex {
  private readonly exact = new Map<string, Pattern[]>();
  private readonly stems = new Map<string, Pattern[]>();
  private minStem = Infinity;
  private maxStem = 0;

  constructor(lists: Partial<Record<Theme, readonly string[]>>) {
    THEME_IDS.forEach((theme, index) => {
      for (const keyword of lists[theme] ?? []) {
        const words = keyword.split(' ').map((w) => {
          const stem = w.endsWith('*');
          return { text: stem ? w.slice(0, -1) : w, stem };
        });
        const pattern: Pattern = { theme: index, words };
        const first = words[0];
        if (first.stem) {
          addTo(this.stems, first.text, pattern);
          this.minStem = Math.min(this.minStem, first.text.length);
          this.maxStem = Math.max(this.maxStem, first.text.length);
        } else {
          addTo(this.exact, first.text, pattern);
        }
      }
    });
  }

  /** Calls `found(theme, length)` for every keyword that matches starting at token `at`. */
  matchesAt(
    tokens: readonly string[],
    at: number,
    found: (theme: number, length: number) => void,
  ): void {
    const token = tokens[at];
    const consider = (patterns: Pattern[] | undefined) => {
      for (const p of patterns ?? []) {
        if (patternMatchesAt(tokens, at, p)) found(p.theme, p.words.length);
      }
    };
    consider(this.exact.get(token));
    const longest = Math.min(token.length, this.maxStem);
    for (let len = this.minStem; len <= longest; len++) {
      consider(this.stems.get(token.slice(0, len)));
    }
  }
}

function addTo(map: Map<string, Pattern[]>, key: string, pattern: Pattern) {
  const list = map.get(key);
  if (list) list.push(pattern);
  else map.set(key, [pattern]);
}

const KEYWORD_INDEX = new PatternIndex(KEYWORDS);
const NOT_THIS_THEME_INDEX = new PatternIndex(NOT_THIS_THEME);

/** Lowercase words with accents, `'s` and apostrophes removed. */
export function tokenize(text: string): string[] {
  return (
    text
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      // "let's go" is "let us go", not "let go" (forgiveness).
      .replace(/\blet['‘’ʼ`]s\b/g, 'let us')
      .replace(/['‘’ʼ`]s\b/g, '')
      // "I'll" is "I will", not "ill" (healing); "we'll" isn't "well".
      .replace(/['‘’ʼ`]ll\b/g, ' will')
      .replace(/['‘’ʼ`]/g, '')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 0)
  );
}

function wordMatches(
  word: string | undefined,
  want: Pattern['words'][number],
): boolean {
  if (word === undefined) return false;
  return want.stem ? word.startsWith(want.text) : word === want.text;
}

function patternMatchesAt(
  tokens: readonly string[],
  at: number,
  pattern: Pattern,
): boolean {
  // The first word was already matched through the index.
  for (let i = 1; i < pattern.words.length; i++) {
    if (!wordMatches(tokens[at + i], pattern.words[i])) return false;
  }
  return true;
}

/**
 * The themes a piece of text is about, in the order of the theme list.
 * Deterministic and pure; returns `[]` for empty text or no match.
 */
export function classifyThemes(text: string): Theme[] {
  if (typeof text !== 'string' || text.trim() === '') return [];

  const tokens = tokenize(text);
  // Per theme, the tokens inside a "not this theme" phrase.
  const blocked = new Map<number, Set<number>>();
  for (let at = 0; at < tokens.length; at++) {
    NOT_THIS_THEME_INDEX.matchesAt(tokens, at, (theme, length) => {
      const marks = blocked.get(theme) ?? new Set<number>();
      for (let i = at; i < at + length; i++) marks.add(i);
      blocked.set(theme, marks);
    });
  }

  const found = new Array<boolean>(THEME_IDS.length).fill(false);
  for (let at = 0; at < tokens.length; at++) {
    KEYWORD_INDEX.matchesAt(tokens, at, (theme, length) => {
      if (found[theme]) return;
      const marks = blocked.get(theme);
      for (let i = at; marks && i < at + length; i++) {
        if (marks.has(i)) return;
      }
      found[theme] = true;
    });
  }

  return THEME_IDS.filter((_, i) => found[i]);
}
