import type { DepositStatus } from '../generated/prisma/client';

/**
 * The deposit state machine. Every status change goes through DepositService, which rejects
 * anything not listed here.
 */
export const DEPOSIT_TRANSITIONS: Record<DepositStatus, readonly DepositStatus[]> = {
  pending: ['active', 'expired'],
  active: ['refund_pending', 'forfeited', 'revoked'],
  refund_pending: ['refunded', 'refund_failed'],
  // → refunded: a refund we gave up on turned out to have gone through.
  refund_failed: ['refund_pending', 'refunded'],
  unmatched: ['refund_pending', 'revoked'],
  forfeited: ['revoked'],
  refunded: [],
  expired: [],
  revoked: [],
};

export function canTransition(from: DepositStatus, to: DepositStatus): boolean {
  return DEPOSIT_TRANSITIONS[from].includes(to);
}
