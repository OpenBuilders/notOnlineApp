import { parseDurationMinutes, parseLotId, parseLotText, parsePriceCents, parseStepPct, parseUserQuery } from './parsers';

const val = <T>(r: { ok: boolean; value?: T }) => (r.ok ? r.value : 'ERR');

describe('parseLotText', () => {
  it('keeps formatting and takes the first non-empty line as the title', () => {
    expect(val(parseLotText('\n  Leica   M3 \nMint, <boxed>', [{ type: 'bold', offset: 3, length: 5 }]))).toEqual({
      title: 'Leica M3',
      html: '\n  <b>Leica</b>   M3 \nMint, &lt;boxed&gt;',
    });
  });
  it('shortens a long first line for the title', () => {
    const r = parseLotText('x'.repeat(200));
    expect(r.ok && r.value.title).toBe(`${'x'.repeat(127)}…`);
  });
  it('rejects empty and too long', () => {
    expect(val(parseLotText('   '))).toBe('ERR');
    expect(val(parseLotText('x'.repeat(851)))).toBe('ERR');
  });
});

describe('parsePriceCents', () => {
  it.each([
    ['100', 10000], ['$100', 10000], ['1,250.50', 125050], ['1250.5', 125050], ['0.99', 99], [' 12 ', 1200],
  ])('%s → %d', (s, c) => expect(val(parsePriceCents(s))).toBe(c));
  it.each(['0', '0.00', 'abc', '-5', '1.234', '', '12345678901'])('rejects %s', (s) => expect(val(parsePriceCents(s))).toBe('ERR'));
});

describe('parseStepPct', () => {
  it.each([['5', 5], ['5%', 5], ['2.5', 2.5], ['100', 100]])('%s → %d', (s, v) => expect(val(parseStepPct(s))).toBe(v));
  it.each(['0', '101', 'five', '1.234'])('rejects %s', (s) => expect(val(parseStepPct(s))).toBe('ERR'));
});

describe('parseDurationMinutes', () => {
  it.each([['24', 1440], ['24h', 1440], ['90m', 90], ['2d', 2880], ['1d 12h', 2160], ['1D12H30M', 2190]])(
    '%s → %d min', (s, m) => expect(val(parseDurationMinutes(s))).toBe(m));
  it.each(['1m', '31d', 'tomorrow', '1.5h', ''])('rejects %s', (s) => expect(val(parseDurationMinutes(s))).toBe('ERR'));
});

describe('parseLotId', () => {
  it.each([['12', 12], ['#7', 7]])('%s → %d', (s, n) => expect(val(parseLotId(s))).toBe(n));
  it.each(['', 'abc', '-1'])('rejects %s', (s) => expect(val(parseLotId(s))).toBe('ERR'));
});

describe('parseUserQuery', () => {
  it('takes a Telegram ID', () => expect(parseUserQuery(' 123456789 ')).toEqual({ ok: true, value: { telegramId: 123456789 } }));
  it.each(['@Alice', 'alice', 'https://t.me/Alice', 't.me/alice', 'https://t.me/alice/', 'https://t.me/alice?start=x', 'http://telegram.me/alice'])(
    'reads %s as the username alice', (q) => expect(parseUserQuery(q)).toEqual({ ok: true, value: { username: 'alice' } }),
  );
  it.each(['', '@', 'a b', '@al', 'https://example.com/alice', '-100123'])('rejects "%s"', (q) => expect(parseUserQuery(q).ok).toBe(false));
});
