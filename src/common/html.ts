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

/** What follows the first non-empty line of the lot text (that line is the title), as plain text; null if nothing. */
export function lotDescriptionText(html: string | null): string | null {
  if (!html) return null;
  const lines = htmlToText(html).split('\n');
  const first = lines.findIndex((l) => l.trim());
  const rest = lines.slice(first + 1).join('\n').trim();
  return rest || null;
}
