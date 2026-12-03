import { nextBidCents, roundTidyCents, tidyIncrementCents } from './pricing';

const usd = (n: number) => Math.round(n * 100);

describe('tidyIncrementCents', () => {
  it.each([
    [0.01, 1], [99.99, 1], [100, 5], [999.99, 5], [1000, 50], [9999.99, 50],
    [10000, 500], [99999.99, 500], [100000, 1000], [5_000_000, 1000],
  ])('$%d → $%d', (price, inc) => expect(tidyIncrementCents(usd(price))).toBe(usd(inc)));
});

describe('roundTidyCents', () => {
  it.each([
    [12.01, 13], [13, 13], [99.5, 100], [100.01, 105], [105, 105], [1001, 1050],
    [10001, 10500], [100001, 101000], [0.01, 1],
  ])('$%d → $%d (always rounds up)', (raw, tidy) => expect(roundTidyCents(usd(raw))).toBe(usd(tidy)));
});

describe('nextBidCents', () => {
  it.each([
    // [current, step%, next]
    [100, 5, 105],      // first bid on a $100 lot
    [105, 5, 115],      // 110.25 → $5 increment
    [12.5, 5, 14],      // 13.125 → $1 increment
    [99, 5, 105],       // 103.95 crosses $100 → $5 increment
    [960, 5, 1050],     // 1008 crosses $1,000 → $50 increment
    [1000, 5, 1050],
    [1000, 2.5, 1050],  // 1025 → 1050
    [20000, 10, 22000],
    [150000, 5, 158000],
    [1, 1, 2],          // tiny step still moves the price
  ])('$%d at %d%% → $%d', (cur, step, next) => expect(nextBidCents(usd(cur), step)).toBe(usd(next)));

  it('is always strictly greater than current', () => {
    for (let c = 1_00; c < 300_000_00; c = Math.ceil(c * 1.37)) {
      for (const step of [0.01, 1, 5, 25]) expect(nextBidCents(c, step)).toBeGreaterThan(c);
    }
  });

  it('handles the max DECIMAL(12,2) magnitude without float drift', () => {
    expect(nextBidCents(9_000_000_000_00, 5)).toBe(9_450_000_000_00);
  });

  it('rejects invalid input', () => {
    expect(() => nextBidCents(0, 5)).toThrow();
    expect(() => nextBidCents(100_00, 0)).toThrow();
  });
});
