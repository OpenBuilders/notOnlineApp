export type DepositRejection = 'no_deposit' | 'backing_other';

/** Whether the user's open deposit lets them bid in this auction; null = yes. */
export function evaluateDepositGate(
  deposit: { status: string; backingAuctionId: number | null } | null,
  auctionId: number,
): DepositRejection | null {
  if (deposit?.status !== 'active') return 'no_deposit';
  // One deposit secures one lead at a time.
  if (deposit.backingAuctionId !== null && deposit.backingAuctionId !== auctionId) return 'backing_other';
  return null;
}
