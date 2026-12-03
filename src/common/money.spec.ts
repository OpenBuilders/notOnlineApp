import { Prisma } from '../generated/prisma/client';
import { formatUsd, fromCents, toCents } from './money';
import { fromDbId, toDbId } from './telegram-id';

describe('money', () => {
  it.each([
    ['0.00', 0],
    ['1.00', 100],
    ['1234.50', 123450],
    ['0.07', 7],
    ['9999999999.99', 999999999999],
  ])('toCents(%s) = %d', (d, c) => expect(toCents(new Prisma.Decimal(d))).toBe(c));

  it('round-trips through Decimal', () => {
    for (const c of [0, 7, 100, 123450, 999999999999]) expect(toCents(fromCents(c))).toBe(c);
  });

  it('rejects sub-cent amounts', () => expect(() => toCents('1.005')).toThrow());

  it('formats', () => {
    expect(formatUsd(105_00)).toBe('$105');
    expect(formatUsd(1_234_50)).toBe('$1,234.50');
  });
});

describe('telegram id', () => {
  it('round-trips supergroup ids', () => expect(fromDbId(toDbId(-1001234567890))).toBe(-1001234567890));
});
