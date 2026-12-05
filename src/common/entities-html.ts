import type { MessageEntity } from 'grammy/types';
import { escapeHtml } from './html';

/** Opening and closing HTML tags (Telegram parse_mode HTML) for an entity; null for ones Telegram detects by itself (urls, @mentions, #tags…). */
function tags(e: MessageEntity): [string, string] | null {
  switch (e.type) {
    case 'bold': return ['<b>', '</b>'];
    case 'italic': return ['<i>', '</i>'];
    case 'underline': return ['<u>', '</u>'];
    case 'strikethrough': return ['<s>', '</s>'];
    case 'spoiler': return ['<tg-spoiler>', '</tg-spoiler>'];
    case 'code': return ['<code>', '</code>'];
    case 'pre':
      return e.language
        ? [`<pre><code class="language-${escapeHtml(e.language)}">`, '</code></pre>']
        : ['<pre>', '</pre>'];
    case 'text_link': return [`<a href="${escapeHtml(e.url)}">`, '</a>'];
    case 'text_mention': return [`<a href="tg://user?id=${e.user.id}">`, '</a>'];
    case 'custom_emoji': return [`<tg-emoji emoji-id="${escapeHtml(e.custom_emoji_id)}">`, '</tg-emoji>'];
    case 'blockquote': return ['<blockquote>', '</blockquote>'];
    case 'expandable_blockquote': return ['<blockquote expandable>', '</blockquote>'];
    default: return null;
  }
}

/**
 * Turn a message's text + entities back into Telegram HTML, so formatting the admin typed
 * (bold, links, quotes, custom emoji…) survives being stored and re-sent. Offsets are UTF-16, like JS strings.
 */
export function entitiesToHtml(text: string, entities: readonly MessageEntity[] = []): string {
  const items = entities
    .map((e) => ({ start: e.offset, end: e.offset + e.length, tags: tags(e) }))
    .filter((e): e is { start: number; end: number; tags: [string, string] } => e.tags !== null && e.end > e.start)
    // Outer entities first: earlier start, then longer.
    .sort((a, b) => a.start - b.start || b.end - a.end);

  const bounds = [...new Set([0, text.length, ...items.flatMap((e) => [e.start, e.end])])]
    .filter((i) => i >= 0 && i <= text.length)
    .sort((a, b) => a - b);

  let out = '';
  const open: typeof items = [];
  for (let k = 0; k < bounds.length; k++) {
    const i = bounds[k];
    // Close everything ending here. If an entity that ends here isn't innermost (overlap), close the
    // ones inside it too and reopen them right after.
    const endsHere = open.findIndex((e) => e.end <= i);
    if (endsHere !== -1) {
      const closed = open.splice(endsHere);
      for (const e of [...closed].reverse()) out += e.tags[1];
      for (const e of closed) if (e.end > i) { out += e.tags[0]; open.push(e); }
    }
    for (const e of items) if (e.start === i) { out += e.tags[0]; open.push(e); }
    if (k + 1 < bounds.length) out += escapeHtml(text.slice(i, bounds[k + 1]));
  }
  for (const e of open.reverse()) out += e.tags[1];
  return out;
}
