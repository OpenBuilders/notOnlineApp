/** Validation/parsing of admin input in the /new wizard. Error texts are shown to the admin. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = <T = never>(error: string): Parsed<T> => ({ ok: false, error });

export const MAX_TITLE = 128;
export const MAX_PROPERTIES = 4;
export const MAX_PROP_KEY = 32;
export const MAX_PROP_VALUE = 128;
export const MAX_URL = 512;
export const MAX_PRICE_CENTS = 9_999_999_999_99; // DECIMAL(12,2)
export const MIN_DURATION_MIN = 5;
export const MAX_DURATION_MIN = 30 * 24 * 60;

export interface Property {
  key: string;
  value: string;
}

export function parseTitle(input: string): Parsed<string> {
  const t = input.replace(/\s+/g, ' ').trim();
  if (!t) return fail('The title can’t be empty.');
  if (t.length > MAX_TITLE) return fail(`The title is too long (${t.length}/${MAX_TITLE} characters).`);
  return ok(t);
}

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

/** One "Key: Value" per line, up to 4 lines. Leading bullets are ignored. */
export function parseProperties(input: string): Parsed<Property[]> {
  const lines = input.split('\n').map((l) => l.replace(/^\s*[•\-*]\s*/, '').trim()).filter(Boolean);
  if (lines.length === 0) return fail('Send at least one line like “Year: 1990”, or tap Skip.');
  if (lines.length > MAX_PROPERTIES) return fail(`At most ${MAX_PROPERTIES} properties, you sent ${lines.length}.`);
  const props: Property[] = [];
  for (const line of lines) {
    const i = line.indexOf(':');
    const key = i > 0 ? line.slice(0, i).trim() : '';
    const value = i > 0 ? line.slice(i + 1).trim() : '';
    if (!key || !value) return fail(`“${line}” — use the format Key: Value.`);
    if (key.length > MAX_PROP_KEY) return fail(`Name “${key}” is too long (max ${MAX_PROP_KEY}).`);
    if (value.length > MAX_PROP_VALUE) return fail(`Value for “${key}” is too long (max ${MAX_PROP_VALUE}).`);
    props.push({ key, value });
  }
  return ok(props);
}

export function parseUrl(input: string): Parsed<string> {
  const s = input.trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return fail('Send a full link starting with https://');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail('Only http(s) links are supported.');
  if (s.length > MAX_URL) return fail(`The link is too long (max ${MAX_URL} characters).`);
  return ok(u.toString());
}

/** "12" or "#12" */
export function parseLotId(input: string): Parsed<number> {
  const m = /^#?(\d{1,9})$/.exec(input.trim());
  return m ? ok(Number(m[1])) : fail('Send a lot number, e.g. /cancel 12');
}
