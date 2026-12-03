import {
  parseDurationMinutes, parseLotId, parsePriceCents, parseProperties, parseStepPct, parseTitle, parseUrl,
} from './parsers';

const val = <T>(r: { ok: boolean; value?: T }) => (r.ok ? r.value : 'ERR');

describe('parseTitle', () => {
  it('trims and collapses whitespace', () => expect(val(parseTitle('  Leica   M3 \n 1957 '))).toBe('Leica M3 1957'));
  it('rejects empty and too long', () => {
    expect(val(parseTitle('   '))).toBe('ERR');
    expect(val(parseTitle('x'.repeat(129)))).toBe('ERR');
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

describe('parseProperties', () => {
  it('parses lines, ignores bullets and blank lines', () =>
    expect(val(parseProperties('• Year: 1990\n\n- Condition: Mint: boxed'))).toEqual([
      { key: 'Year', value: '1990' },
      { key: 'Condition', value: 'Mint: boxed' },
    ]));
  it('rejects more than 4 and malformed lines', () => {
    expect(val(parseProperties('a:1\nb:2\nc:3\nd:4\ne:5'))).toBe('ERR');
    expect(val(parseProperties('just text'))).toBe('ERR');
    expect(val(parseProperties(': value'))).toBe('ERR');
  });
});

describe('parseUrl', () => {
  it('accepts https', () => expect(val(parseUrl('https://example.com/lot/1'))).toBe('https://example.com/lot/1'));
  it.each(['example.com', 'ftp://x.com/a', 'javascript:alert(1)'])('rejects %s', (s) => expect(val(parseUrl(s))).toBe('ERR'));
});

describe('parseLotId', () => {
  it.each([['12', 12], ['#7', 7]])('%s → %d', (s, n) => expect(val(parseLotId(s))).toBe(n));
  it.each(['', 'abc', '-1'])('rejects %s', (s) => expect(val(parseLotId(s))).toBe('ERR'));
});
