/** Escape text for Telegram HTML parse_mode. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Plain text of Telegram HTML: tags dropped (custom emoji keep their fallback emoji), entities decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/**
 * Emoji: pictographs (©, ® and ™ excepted), keycaps (1️⃣), flags, skin tones, and the joiners and
 * selectors that glue emoji sequences together.
 */
const EMOJI = /[0-9#*]️?⃣|(?![©®™])\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}️‍⃣]/gu;

/** Text with emoji removed and the spaces they leave behind tidied. */
export function stripEmoji(s: string): string {
  return s
    .replace(EMOJI, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/^[ \t]+/gm, '')
    .trim();
}

type Keep = 'b' | 'i';
const KEEP: Record<string, Keep> = { b: 'b', strong: 'b', i: 'i', em: 'i' };

/**
 * Telegram HTML reduced to bold and italic: other tags are dropped (their text kept), custom
 * emoji are dropped whole, other emoji removed. Text stays HTML-escaped; tags come out balanced.
 */
function boldItalicOnly(html: string): string {
  let out = '';
  const open: Keep[] = [];
  let inEmoji = 0;
  for (const [tok, slash, name] of html.matchAll(/<(\/?)([a-zA-Z-]+)[^>]*>|[^<]+|</g)) {
    if (!name) {
      if (!inEmoji) out += tok.replace(EMOJI, '');
      continue;
    }
    const tag = name.toLowerCase();
    if (tag === 'tg-emoji') {
      inEmoji = Math.max(0, inEmoji + (slash ? -1 : 1));
      continue;
    }
    const k = KEEP[tag];
    if (!k) continue;
    if (!slash) {
      out += `<${k}>`;
      open.push(k);
    } else {
      const at = open.lastIndexOf(k);
      if (at === -1) continue;
      const inner = open.splice(at);
      out += inner.reverse().map((t) => `</${t}>`).join('');
      inner.reverse().slice(1).forEach((t) => { out += `<${t}>`; open.push(t); });
    }
  }
  return out + open.reverse().map((t) => `</${t}>`).join('');
}

/** Visible text of bold/italic-only HTML. */
const visible = (h: string) => h.replace(/<\/?[bi]>/g, '');

/**
 * What follows the first non-empty line of the lot text (that line is the title), as HTML with
 * only bold and italic kept and emoji removed; null if nothing.
 */
export function lotDescriptionHtml(html: string | null): string | null {
  if (!html) return null;
  const h = boldItalicOnly(html);

  // Split after the title line, reopening bold/italic that span the line break.
  const open: Keep[] = [];
  let seenText = false;
  let rest = '';
  for (let i = 0; i < h.length; i++) {
    const tag = /^<(\/?)([bi])>/.exec(h.slice(i, i + 4));
    if (tag) {
      if (tag[1]) open.splice(open.lastIndexOf(tag[2] as Keep), 1);
      else open.push(tag[2] as Keep);
      i += tag[0].length - 1;
    } else if (h[i] === '\n' && seenText) {
      rest = open.map((t) => `<${t}>`).join('') + h.slice(i + 1);
      break;
    } else if (!/\s/.test(h[i])) {
      seenText = true;
    }
  }

  let out = rest
    // Whitespace at the edges of bold/italic goes outside the tags ("<b>stuff </b>" → "<b>stuff</b> ").
    .replace(/([ \t]+)((?:<\/[bi]>)+)/g, '$2$1')
    .replace(/((?:<[bi]>)+)([ \t]+)/g, '$2$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n');
  // Drop formatting around nothing, then whitespace at the very start/end (also inside tags).
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(/<([bi])>(\s*)<\/\1>/g, '$2');
  }
  out = out.replace(/^((?:<[bi]>)*)\s+/, '$1').replace(/\s+((?:<\/[bi]>)*)$/, '$1').trim();
  return visible(out).trim() ? out : null;
}
