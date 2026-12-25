import { canTransition, DEPOSIT_TRANSITIONS } from './deposit-state';
import type { DepositStatus } from '../generated/prisma/client';

const VALID = [
  'pending→active', 'pending→expired',
  'active→refund_pending', 'active→forfeited',
  'refund_pending→refunded', 'refund_pending→refund_failed',
  'refund_failed→refund_pending', 'refund_failed→refunded',
  'unmatched→refund_pending',
  'active→revoked', 'forfeited→revoked', 'unmatched→revoked',
];
const statuses = Object.keys(DEPOSIT_TRANSITIONS) as DepositStatus[];
const pairs = statuses.flatMap((from) => statuses.map((to) => [from, to] as const));

describe('deposit state machine', () => {
  it.each(pairs)('%s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(VALID.includes(`${from}→${to}`));
  });
});
