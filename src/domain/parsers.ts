import type { MessageEntity } from 'grammy/types';
import { entitiesToHtml } from '../common/entities-html';
/** Validation/parsing of admin input in the /new wizard. Error texts are shown to the admin. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = <T = never>(error: string): Parsed<T> => ({ ok: false, error });

export const MAX_TITLE = 128;
/** Leaves room for the auction lines under Telegram's 1024-character caption limit. */
export const MAX_LOT_TEXT = 850;
export const MAX_PRICE_CENTS = 9_999_999_999_99; // DECIMAL(12,2)
export const MIN_DURATION_MIN = 5;
export const MAX_DURATION_MIN = 30 * 24 * 60;

export function parsePriceCents(input: string): Parsed<number> {
  const s = input.trim().replace(/^\$/, '').replace(/[\s,]/g, '');
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return fail('Send a price in USD, like 100 or 1250.50.');
  const [int, frac = ''] = s.split('.');
  const cents = Number(int) * 100 + Number(frac.padEnd(2, '0'));
  if (cents <= 0) return fail('The price must be greater than $0.');
  if (cents > MAX_PRICE_CENTS) return fail('That price is too large.');
  return ok(cents);
}

export function parseStepPct(input: string): Parsed<number> {
  const s = input.trim().replace(/%$/, '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return fail('Send the bid step as a percentage, like 5 or 2.5.');
  const v = Number(s);
  if (v <= 0 || v > 100) return fail('The bid step must be more than 0% and at most 100%.');
  return ok(v);
}

/** "24h", "90m", "2d", "1d 12h"; a bare number means hours. */
export function parseDurationMinutes(input: string): Parsed<number> {
  const s = input.trim().toLowerCase();
  let minutes: number;
  if (/^\d+$/.test(s)) {
    minutes = Number(s) * 60;
  } else if (/^(\d+\s*[dhm]\s*)+$/.test(s)) {
    const unit = { d: 1440, h: 60, m: 1 } as const;
    minutes = [...s.matchAll(/(\d+)\s*([dhm])/g)].reduce((acc, m) => acc + Number(m[1]) * unit[m[2] as 'd' | 'h' | 'm'], 0);
  } else {
    return fail('Send a duration like 24h, 90m, 2d or 1d 12h.');
  }
  if (minutes < MIN_DURATION_MIN) return fail(`The minimum duration is ${MIN_DURATION_MIN} minutes.`);
  if (minutes > MAX_DURATION_MIN) return fail('The maximum duration is 30 days.');
  return ok(minutes);
}

/** The lot text: title + description with the admin's own formatting. */
export interface LotText {
  /** First line, plain — used wherever the lot is named (lists, notices, API). */
  title: string;
  /** The whole message as Telegram HTML. */
  html: string;
}

/** The lot text as sent by the admin (text + formatting entities). */
export function parseLotText(text: string, entities: readonly MessageEntity[] = []): Parsed<LotText> {
  if (!text.trim()) return fail('The text can’t be empty.');
  if (text.length > MAX_LOT_TEXT) return fail(`The text is too long (${text.length}/${MAX_LOT_TEXT} characters).`);
  const firstLine = text.split('\n').find((l) => l.trim())!.replace(/\s+/g, ' ').trim();
  const title = firstLine.length > MAX_TITLE ? `${firstLine.slice(0, MAX_TITLE - 1)}…` : firstLine;
  return ok({ title, html: entitiesToHtml(text, entities) });
}

/** "12" or "#12" */
export function parseLotId(input: string): Parsed<number> {
  const m = /^#?(\d{1,9})$/.exec(input.trim());
  return m ? ok(Number(m[1])) : fail('Send a lot number, e.g. /cancel 12');
}

/** Which user an admin means: a Telegram id, a username (with or without @), or a t.me link. */
export type UserQuery = { telegramId: number } | { username: string };

export function parseUserQuery(input: string): Parsed<UserQuery> {
  const s = input.trim();
  if (/^\d{1,15}$/.test(s)) return ok({ telegramId: Number(s) });
  const m = /^(?:@|(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/)?([a-z]\w{3,31})(?:[/?].*)?$/i.exec(s);
  return m ? ok({ username: m[1].toLowerCase() }) : fail('Send a Telegram ID, a @username or a t.me link.');
}
