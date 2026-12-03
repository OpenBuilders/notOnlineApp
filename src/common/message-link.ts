/**
 * Public-ish link to a message in a supergroup: https://t.me/c/<id without -100>/<message id>.
 * Works for group members. Basic groups have no message links → null.
 */
export function messageLink(chatId: number, messageId: number): string | null {
  const s = String(chatId);
  return s.startsWith('-100') ? `https://t.me/c/${s.slice(4)}/${messageId}` : null;
}
