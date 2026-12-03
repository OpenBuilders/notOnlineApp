import { formatDuration, formatRemaining } from './format';

describe('formatDuration', () => {
  it.each([[1440, '1d'], [90, '1h 30m'], [2190, '1d 12h 30m'], [5, '5m']])('%d → %s', (m, s) => expect(formatDuration(m)).toBe(s));
});

describe('formatRemaining', () => {
  const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
  it.each([
    [2 * D + 3 * H + 5 * M, '2d 3h'], [D, '1d'], [D + 30 * M, '1d'], [2 * H, '2h'], [23 * H + 59 * M + 30 * S, '23h 59m'], [5 * M + 10 * S, '5m'],
    [59 * S + 1, '1m'], [59 * S, '59s'], [45 * S, '45s'], [1, '1s'], [0, 'ending…'], [-5, 'ending…'],
  ])('%d ms → %s', (ms, s) => expect(formatRemaining(ms)).toBe(s));
});
