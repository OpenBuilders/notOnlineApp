/**
 * Price rules. All amounts are integer cents.
 *
 * round_tidy rounds UP to a "nice" increment chosen by the magnitude of the price  [ASSUMED]:
 *   < $100 → $1,  < $1,000 → $5,  < $10,000 → $50,  < $100,000 → $500,  else $1,000
 */
export function tidyIncrementCents(cents: number): number {
  if (cents < 100_00) return 1_00;
  if (cents < 1_000_00) return 5_00;
  if (cents < 10_000_00) return 50_00;
  if (cents < 100_000_00) return 500_00;
  return 1_000_00;
}

export function roundTidyCents(cents: number): number {
  const inc = tidyIncrementCents(cents);
  return Math.ceil(cents / inc) * inc;
}

/**
 * Next bid = round_tidy(current × (1 + step/100)), strictly greater than current.
 * The same rule applies to the first bid, where `current` is the start price.
 */
export function nextBidCents(currentCents: number, stepPct: number): number {
  const basisPoints = Math.round(stepPct * 100);
  if (!Number.isSafeInteger(currentCents) || currentCents <= 0) throw new Error(`Invalid price: ${currentCents}`);
  if (basisPoints <= 0) throw new Error(`Invalid bid step: ${stepPct}`);
  // BigInt: cents × 1e4 can exceed 2^53 for large prices
  const num = BigInt(currentCents) * BigInt(10_000 + basisPoints);
  const raw = Number((num + 9_999n) / 10_000n); // ceil to whole cents
  const next = roundTidyCents(raw);
  return next > currentCents ? next : currentCents + tidyIncrementCents(currentCents);
}
