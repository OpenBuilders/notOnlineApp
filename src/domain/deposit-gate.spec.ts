import { evaluateDepositGate } from './deposit-gate';

describe('evaluateDepositGate', () => {
  it('needs an active deposit', () => {
    expect(evaluateDepositGate(null, 1)).toBe('no_deposit');
    expect(evaluateDepositGate({ status: 'active', backingAuctionId: null }, 1)).toBeNull();
  });
  it.each(['pending', 'refund_pending', 'refunded', 'refund_failed', 'forfeited', 'expired', 'unmatched', 'revoked'])(
    'rejects %s', (status) => expect(evaluateDepositGate({ status, backingAuctionId: null }, 1)).toBe('no_deposit'),
  );
  it('backs one lead at a time', () => {
    expect(evaluateDepositGate({ status: 'active', backingAuctionId: 2 }, 1)).toBe('backing_other');
    expect(evaluateDepositGate({ status: 'active', backingAuctionId: 1 }, 1)).toBeNull();
  });
});
