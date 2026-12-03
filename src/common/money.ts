import { Prisma } from '../generated/prisma/client';

/**
 * Money is DECIMAL(12,2) in MySQL (Prisma.Decimal in the client) and integer cents in
 * domain logic, so price maths never touches floats.
 */
export function toCents(d: Prisma.Decimal | string | number): number {
  const cents = new Prisma.Decimal(d).mul(100);
  if (!cents.isInteger()) throw new Error(`Amount has more than 2 decimals: ${d}`);
  return cents.toNumber();
}

export function fromCents(cents: number): Prisma.Decimal {
  if (!Number.isSafeInteger(cents)) throw new Error(`Cents must be an integer: ${cents}`);
  return new Prisma.Decimal(cents).div(100);
}

/** "$1,234" or "$1,234.50" */
export function formatUsd(cents: number): string {
  const opts = cents % 100 === 0 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2 };
  return '$' + (cents / 100).toLocaleString('en-US', opts);
}
