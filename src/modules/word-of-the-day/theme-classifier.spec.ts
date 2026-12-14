import {
  THEMES,
  THEME_IDS,
  THEME_LABELS,
  isTheme,
  type Theme,
} from '../../types/themes';
import { classifyThemes, tokenize } from './theme-classifier';

describe('themes list', () => {
  it('has the 28 themes from backend.md §12.2, in order, with labels', () => {
    expect(THEME_IDS).toEqual([
      'anxiety',
      'peace',
      'provision',
      'work',
      'healing',
      'strength',
      'waiting',
      'guidance',
      'family',
      'marriage',
      'children',
      'friendship',
      'forgiveness',
      'purity',
      'faith',
      'courage',
      'grief',
      'comfort',
      'thanksgiving',
      'praise',
      'purpose',
      'wisdom',
      'protection',
      'restoration',
      'love',
      'obedience',
      'hope',
      'joy',
    ]);
    expect(THEME_LABELS.provision).toBe("God's provision");
    expect(THEME_LABELS.work).toBe('your work');
    for (const t of THEMES) expect(t.label.length).toBeGreaterThan(0);
  });

  it('isTheme', () => {
    expect(isTheme('joy')).toBe(true);
    expect(isTheme('Joy')).toBe(false);
    expect(isTheme('finance')).toBe(false);
    expect(isTheme(3)).toBe(false);
  });
});

describe('classifyThemes', () => {
  const cases: ReadonlyArray<readonly [string, Theme[]]> = [
    // Short and single-theme
    [
      'Lord, please heal my mum. The doctors say it is cancer.',
      ['healing', 'family'],
    ],
    ["I'm so tired. Give me strength to keep going.", ['strength']],
    [
      'Guide me on whether to take the offer in Abuja or stay in Lagos.',
      ['guidance'],
    ],
    ['Hallelujah! I praise You and worship You, You are worthy.', ['praise']],
    ['Restore the years the locust has eaten in my life', ['restoration']],
    ['Lord help my faith, I am struggling with doubt', ['faith']],
    ['I want to know my purpose and fulfil my destiny', ['purpose']],
    [
      'Lord deliver me from lust and pornography. I want a clean heart.',
      ['purity'],
    ],
    [
      'Lord help me stay consistent in my walk with You this year',
      ['obedience'],
    ],
    [
      'Pray for my husband and our marriage, we have been fighting a lot.',
      ['marriage'],
    ],
    // "Father" as a way to address God is not family
    [
      "Father I need a job. It's been 8 months since I was laid off and rent is due next week.",
      ['provision', 'work'],
    ],
    // Mixed themes
    [
      'Help me not to worry about tomorrow, give me Your peace.',
      ['anxiety', 'peace'],
    ],
    [
      'Thank You Jesus for answered prayer! My visa came through!!',
      ['guidance', 'thanksgiving'],
    ],
    [
      'Lord we trust You for the fruit of the womb. 5 years of waiting.',
      ['waiting', 'children', 'faith'],
    ],
    [
      'Every arrow of the enemy fired at my family, go back to sender in Jesus name!',
      ['family', 'protection'],
    ],
    [
      'Help me forgive my brother for what he did. I am still bitter.',
      ['family', 'forgiveness'],
    ],
    [
      'We lost my dad last month. Comfort my mother and my siblings.',
      ['family', 'grief', 'comfort'],
    ],
    ['Give me courage to speak up at work tomorrow', ['work', 'courage']],
    [
      'Teach my children to love You and obey You.',
      ['children', 'love', 'obedience'],
    ],
    [
      'I feel so lonely in this new city, send me good friends',
      ['friendship', 'comfort'],
    ],
    [
      'My business is not moving, Lord send customers and money',
      ['provision', 'work'],
    ],
    [
      'Please let this anxiety go. Restore my joy.',
      ['anxiety', 'restoration', 'joy'],
    ],
    [
      'Lord I give you all the glory for the safe delivery of our baby girl',
      ['children', 'praise', 'protection'],
    ],
    [
      "I don't know what to do with my life. Show me the next step and give me hope.",
      ['guidance', 'hope'],
    ],
    [
      'Pray for my friend Tola who just lost her husband. She is grieving.',
      ['marriage', 'friendship', 'grief'],
    ],
    [
      'Help me be a better husband and father, patient with the kids.',
      ['marriage', 'children'],
    ],
    [
      'I bind every spirit of untimely death, I and my household are protected',
      ['family', 'protection'],
    ],
    // Nigerian English, pidgin and informal wording
    ['Abeg Lord, make sapa leave my house this month o', ['provision']],
    ['Lord I need a breakthrough this year', ['hope']],
    ['Let your favor locate me this week', ['provision']],
    ['my favourite worship song keeps me going', ['praise']],
    [
      'journey mercies as we travel to the village for Christmas',
      ['protection'],
    ],
    [
      'my JAMB result is coming out tomorrow, I need wisdom and favour',
      ['provision', 'wisdom'],
    ],
    ['Make I no fear, God, this wahala too much for my head', ['anxiety']],
    [
      'Father I pray for my pikin wey dey sick, heal am',
      ['healing', 'children'],
    ],
    [
      'Thank u God for my testimony, God did it again!! I’m so happy',
      ['thanksgiving', 'joy'],
    ],
    [
      "Lord I'm broke and the school fees are due. Provide for me",
      ['provision'],
    ],
    // Typos
    ['heal my helth and give me sound sleep at night', ['peace', 'healing']],
    [
      'Lord, make my marrige work, restore love in our home',
      ['work', 'family', 'marriage', 'restoration', 'love'],
    ],
    // Long, many themes
    [
      `Father, this year has been hard. My husband lost his job in March and we have been
      struggling to pay rent and the children's school fees. I am anxious all the time and
      can't sleep. Please provide for us, open a door for him at work, protect our home, and
      give me peace. I still trust You. Thank You for keeping us so far.`,
      [
        'anxiety',
        'peace',
        'provision',
        'work',
        'family',
        'marriage',
        'children',
        'faith',
        'thanksgiving',
        'protection',
      ],
    ],
  ];

  it.each(cases)('%s', (text, expected) => {
    expect(classifyThemes(text)).toEqual(expected);
  });

  it('has 30+ realistic cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  it('returns [] for no match', () => {
    expect(
      classifyThemes('Lord, have Your way in my life today. Amen.'),
    ).toEqual([]);
    expect(classifyThemes('In Jesus name')).toEqual([]);
    expect(classifyThemes('12345 !!! ???')).toEqual([]);
  });

  it('returns [] for empty and whitespace-only input', () => {
    expect(classifyThemes('')).toEqual([]);
    expect(classifyThemes('   ')).toEqual([]);
    expect(classifyThemes('\n\t \r\n')).toEqual([]);
  });

  it('ignores case, punctuation, accents and apostrophes', () => {
    expect(classifyThemes('HEAL MY BODY!!!')).toEqual(['healing']);
    expect(classifyThemes('heal-my-body')).toEqual(['healing']);
    expect(classifyThemes("God's provision")).toEqual(['provision']);
    expect(classifyThemes('I can’t sleep at night')).toEqual(['anxiety']);
    expect(classifyThemes('my fiancé')).toEqual(['marriage']);
    expect(tokenize("God's  HEALING—can’t, in-law")).toEqual([
      'god',
      'healing',
      'cant',
      'in',
      'law',
    ]);
  });

  it('matches simple word stems', () => {
    for (const w of ['heal', 'healing', 'healed', 'heals']) {
      expect(classifyThemes(w)).toEqual(['healing']);
    }
    for (const w of ['worry', 'worried', 'worrying', 'worries']) {
      expect(classifyThemes(w)).toEqual(['anxiety']);
    }
    for (const w of ['forgive', 'forgiven', 'forgiveness', 'forgiving']) {
      expect(classifyThemes(w)).toEqual(['forgiveness']);
    }
  });

  it('counts "health" as healing, on purpose (same as the app)', () => {
    expect(classifyThemes('I am in good health')).toEqual(['healing']);
    expect(classifyThemes('healthy pregnancy')).toEqual([
      'healing',
      'children',
    ]);
  });

  it('does not fire on a keyword inside another word', () => {
    // rent/parents, work/network+homework, joy/enjoy, kid/kidney, path/pathetic,
    // destiny/destination, pain/painting, strong/stronghold, pray/spray
    expect(
      classifyThemes(
        'my parents network homework spray enjoy kidney pathetic destination painting stronghold',
      ),
    ).toEqual(['family']);
    expect(classifyThemes('rented')).toEqual([]);
    expect(classifyThemes('sinusitis')).toEqual([]);
  });

  it('does not tag everyday prayer words about God (reviewer fixes)', () => {
    // "I'll" used to become "ill" (healing).
    expect(classifyThemes("Lord I'll keep going, we'll be fine")).toEqual([]);
    // "Holy Spirit", "Your Son", "Your child", "Jesus died" are about God, not purity,
    // children or grief.
    expect(
      classifyThemes(
        'Fill me with your Holy Spirit. I am your child, a child of God. In the name of your Son Jesus, who died for me.',
      ),
    ).toEqual([]);
    // The person's own children and losses still count.
    expect(classifyThemes('my son is sick')).toEqual(['healing', 'children']);
    expect(classifyThemes('our child')).toEqual(['children']);
    expect(classifyThemes('my mum died last week')).toEqual([
      'family',
      'grief',
    ]);
    expect(classifyThemes('help me live holy')).toEqual(['purity']);
    expect(classifyThemes('I am ill')).toEqual(['healing']);
  });

  it('is deterministic and returns themes in list order', () => {
    const text = 'joy peace anxiety joy healing peace';
    expect(classifyThemes(text)).toEqual([
      'anxiety',
      'peace',
      'healing',
      'joy',
    ]);
    expect(classifyThemes(text)).toEqual(classifyThemes(text));
  });

  it('stays fast on 64 KB of text', () => {
    const chunk = 'Lord please guide my steps and keep my family safe today. ';
    const big = chunk.repeat(Math.ceil(65536 / chunk.length)).slice(0, 65536);
    const noMatch = 'zzz qqq lorem ipsum '.repeat(3277).slice(0, 65536);
    const start = performance.now();
    expect(classifyThemes(big)).toEqual(['guidance', 'family', 'protection']);
    expect(classifyThemes(noMatch)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('never logs the text', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (m) => jest.spyOn(console, m).mockImplementation(() => undefined),
    );
    try {
      classifyThemes('secret prayer about my rent and my marriage');
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
