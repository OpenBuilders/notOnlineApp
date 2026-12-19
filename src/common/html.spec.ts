import { htmlToText, lotDescriptionHtml, stripEmoji } from './html';

describe('htmlToText', () => {
  it('drops tags, keeps custom emoji fallbacks, decodes entities', () => {
    expect(htmlToText('<b>Random shit <tg-emoji emoji-id="1">💩</tg-emoji></b> &lt;a&gt; &amp; &quot;b&quot;')).toBe(
      'Random shit 💩 <a> & "b"',
    );
    expect(htmlToText('&amp;lt;')).toBe('&lt;'); // decoded once, not twice
  });
});

describe('stripEmoji', () => {
  it('removes emoji (sequences, flags, keycaps, skin tones) and tidies spaces', () => {
    expect(stripEmoji('🔥 Leica M3 🔥 sale')).toBe('Leica M3 sale');
    expect(stripEmoji('Team 👨‍👩‍👧 1️⃣ 🇩🇪 👍🏽 ❤️ done')).toBe('Team done');
    expect(stripEmoji('Random shit 💩')).toBe('Random shit');
  });
  it('keeps ©, ®, ™, digits and other scripts', () => {
    expect(stripEmoji('Leica™ © 1957 ® №5 Привет')).toBe('Leica™ © 1957 ® №5 Привет');
  });
});

describe('lotDescriptionHtml', () => {
  it('is everything after the title line, keeping only bold and italic, without emoji', () => {
    expect(
      lotDescriptionHtml(
        'Random shit <tg-emoji emoji-id="1">💩</tg-emoji>\n\nThis <b>stuff 🔥</b> was in my <a href="https://x.y">box</a> &amp; <i>more</i>\n<blockquote>sell <u>it</u> <tg-emoji emoji-id="2">👍</tg-emoji></blockquote>\n',
      ),
    ).toBe('This <b>stuff</b> was in my box &amp; <i>more</i>\nsell it');
  });
  it('maps strong/em, keeps nesting, reopens formatting that spans the title line', () => {
    expect(lotDescriptionHtml('<b>Title\nbold <i>both</i></b> plain')).toBe('<b>bold <i>both</i></b> plain');
    expect(lotDescriptionHtml('T\n<strong>s</strong> <em>e</em>')).toBe('<b>s</b> <i>e</i>');
  });
  it('drops formatting left empty by removed emoji', () => {
    expect(lotDescriptionHtml('T\n<b>🔥</b> text <i> </i>')).toBe('text');
  });
  it('skips blank lines before the title', () => expect(lotDescriptionHtml('\n\n<b>Title</b>\nmore')).toBe('more'));
  it('is null with only a title, only emoji after it, or no lot text', () => {
    expect(lotDescriptionHtml('<b>Title</b>\n  ')).toBeNull();
    expect(lotDescriptionHtml('Title\n<b>🔥🔥</b>')).toBeNull();
    expect(lotDescriptionHtml(null)).toBeNull();
  });
});
