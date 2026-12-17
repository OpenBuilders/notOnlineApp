import { htmlToText, lotDescriptionText } from './html';

describe('htmlToText', () => {
  it('drops tags, keeps custom emoji fallbacks, decodes entities', () => {
    expect(htmlToText('<b>Random shit <tg-emoji emoji-id="1">💩</tg-emoji></b> &lt;a&gt; &amp; &quot;b&quot;')).toBe(
      'Random shit 💩 <a> & "b"',
    );
    expect(htmlToText('&amp;lt;')).toBe('&lt;'); // decoded once, not twice
  });
});

describe('lotDescriptionText', () => {
  it('is everything after the title line, trimmed', () => {
    expect(
      lotDescriptionText(
        'Random shit <tg-emoji emoji-id="1">💩</tg-emoji>\n\nThis stuff was in my <a href="https://x.y">box</a>\n<blockquote>sell it</blockquote>\n',
      ),
    ).toBe('This stuff was in my box\nsell it');
  });
  it('skips blank lines before the title', () => expect(lotDescriptionText('\n\n<b>Title</b>\nmore')).toBe('more'));
  it('is null with only a title or no lot text', () => {
    expect(lotDescriptionText('<b>Title</b>\n  ')).toBeNull();
    expect(lotDescriptionText(null)).toBeNull();
  });
});
