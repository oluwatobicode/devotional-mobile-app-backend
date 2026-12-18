import { decodeEntities, versesFromHtml } from './passage-html';

// shapes taken from YouVersion's format=html output (BSB, public domain)
const PSALM_3 =
  '<div><div class="d"><span class="yv-v" v="1"></span><span class="yv-vlbl">1</span> A Psalm of David, when he fled from his son Absalom.</div>' +
  '<div class="q1">O LORD, how my foes have increased!</div><div class="q2">How many rise up against me!</div>' +
  '<div class="q1"><span class="yv-v" v="2"></span><span class="yv-vlbl">2</span> Many say of me,</div>' +
  '<div class="q2">“God will not deliver him.”</div><div class="qr">Selah</div>' +
  '<div class="q1"><span class="yv-v" v="4"></span><span class="yv-vlbl">4</span> To the <span class="nd">Lord</span> I cry aloud,</div></div>';

const JOHN_3 =
  '<div><div class="p"><span class="yv-v" v="3"></span><span class="yv-vlbl">3</span> Jesus replied, <span class="wj">“Truly, truly, I tell you, no one can see the kingdom of God unless he is born again.</span> <span class="wj">”</span></div></div>';

describe('versesFromHtml', () => {
  it('splits poetry into verses, joining lines with spaces', () => {
    expect(versesFromHtml(PSALM_3)).toEqual([
      {
        number: 1,
        text: 'A Psalm of David, when he fled from his son Absalom. O LORD, how my foes have increased! How many rise up against me!',
      },
      { number: 2, text: 'Many say of me, “God will not deliver him.” Selah' },
      { number: 4, text: 'To the Lord I cry aloud,' },
    ]);
  });

  it('drops verse labels and inner spans, and the space before a closing quote', () => {
    expect(versesFromHtml(JOHN_3)).toEqual([
      {
        number: 3,
        text: 'Jesus replied, “Truly, truly, I tell you, no one can see the kingdom of God unless he is born again.”',
      },
    ]);
  });

  it('drops section headings and text before the first verse', () => {
    const html =
      '<div class="s1">Jesus and Nicodemus</div><div class="p">intro<span class="yv-v" v="1"></span>Now there was a man.</div>' +
      '<div class="s2">A heading</div><div class="p"><span class="yv-v" v="2"></span>He came at night.</div>';
    expect(versesFromHtml(html)).toEqual([
      { number: 1, text: 'Now there was a man.' },
      { number: 2, text: 'He came at night.' },
    ]);
  });

  it('keeps joined verses as one with endNumber', () => {
    const html =
      '<div class="p"><span class="yv-v" v="17-18"></span><span class="yv-vlbl">17-18</span>Joined text.</div>';
    expect(versesFromHtml(html)).toEqual([
      { number: 17, endNumber: 18, text: 'Joined text.' },
    ]);
  });

  it('merges a verse marked twice and skips empty verses', () => {
    const html =
      '<span class="yv-v" v="5"></span>First half</div><div class="p"><span class="yv-v" v="5"></span>second half.' +
      '<span class="yv-v" v="6"></span>   <span class="yv-v" v="7"></span>Seven.';
    expect(versesFromHtml(html)).toEqual([
      { number: 5, text: 'First half second half.' },
      { number: 7, text: 'Seven.' },
    ]);
  });

  it('decodes entities', () => {
    const html =
      '<span class="yv-v" v="1"></span>Tom &amp; Jerry&#39;s &quot;day&quot; &#x2014; &lt;ok&gt;&nbsp;';
    expect(versesFromHtml(html)).toEqual([
      { number: 1, text: 'Tom & Jerry\'s "day" — <ok>' },
    ]);
  });

  it('no markers → no verses', () => {
    expect(versesFromHtml('<div>Just text</div>')).toEqual([]);
    expect(versesFromHtml('')).toEqual([]);
  });
});

describe('decodeEntities', () => {
  it('leaves unknown and out-of-range entities alone', () => {
    expect(decodeEntities('&bogus; &#0; &#x110000;')).toBe(
      '&bogus; &#0; &#x110000;',
    );
  });
});
