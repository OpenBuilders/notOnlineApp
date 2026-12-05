import { entitiesToHtml } from './entities-html';

describe('entitiesToHtml', () => {
  it('escapes plain text', () => expect(entitiesToHtml('a <b> & "c"')).toBe('a &lt;b&gt; &amp; &quot;c&quot;'));

  it('converts formatting, links, mentions, custom emoji and quotes', () => {
    expect(
      entitiesToHtml('Hi Bob 🔥 see this\nquote', [
        { type: 'bold', offset: 0, length: 2 },
        { type: 'text_mention', offset: 3, length: 3, user: { id: 42, is_bot: false, first_name: 'Bob' } },
        { type: 'custom_emoji', offset: 7, length: 2, custom_emoji_id: '99' },
        { type: 'text_link', offset: 10, length: 3, url: 'https://x.com/?a=1&b=2' },
        { type: 'expandable_blockquote', offset: 19, length: 5 },
      ]),
    ).toBe(
      '<b>Hi</b> <a href="tg://user?id=42">Bob</a> <tg-emoji emoji-id="99">🔥</tg-emoji> ' +
        '<a href="https://x.com/?a=1&amp;b=2">see</a> this\n<blockquote expandable>quote</blockquote>',
    );
  });

  it('nests entities that start together, outer first', () => {
    expect(
      entitiesToHtml('abc def', [{ type: 'bold', offset: 0, length: 3 }, { type: 'italic', offset: 0, length: 7 }]),
    ).toBe('<i><b>abc</b> def</i>');
  });

  it('splits partly overlapping entities into valid HTML', () => {
    expect(
      entitiesToHtml('abcdefghij', [{ type: 'bold', offset: 0, length: 5 }, { type: 'italic', offset: 3, length: 5 }]),
    ).toBe('<b>abc<i>de</i></b><i>fgh</i>ij');
  });

  it('counts offsets in UTF-16 and leaves auto-detected entities as text', () => {
    expect(
      entitiesToHtml('😀 @bob x', [{ type: 'mention', offset: 3, length: 4 }, { type: 'italic', offset: 8, length: 1 }]),
    ).toBe('😀 @bob <i>x</i>');
  });

  it('renders pre with a language', () => {
    expect(entitiesToHtml('x=1', [{ type: 'pre', offset: 0, length: 3, language: 'js' }])).toBe(
      '<pre><code class="language-js">x=1</code></pre>',
    );
  });
});
