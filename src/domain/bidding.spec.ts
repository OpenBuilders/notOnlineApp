import { ANTI_SNIPE_MS, BidState, evaluateBid } from './bidding';

const now = new Date('2026-11-11T12:00:00Z');
const at = (ms: number) => new Date(now.getTime() + ms);
const live: BidState = { status: 'live', currentPriceCents: 100_00, bidStepPct: 5, leaderUserId: null, endsAt: at(3_600_000) };

describe('evaluateBid', () => {
  it('accepts the first bid at the next price (start price + step)', () => {
    expect(evaluateBid(live, 1, 105_00, now)).toEqual({ ok: true, amountCents: 105_00, newEndsAt: null });
  });

  it('accepts a bid over another leader', () => {
    expect(evaluateBid({ ...live, currentPriceCents: 105_00, leaderUserId: 2 }, 1, 115_00, now)).toMatchObject({ ok: true, amountCents: 115_00 });
  });

  it('rejects a stale price and reports the current next price', () => {
    expect(evaluateBid({ ...live, currentPriceCents: 105_00, leaderUserId: 2 }, 1, 105_00, now)).toEqual({
      ok: false, reason: 'price_moved', nextCents: 115_00,
    });
  });

  it('the leader cannot outbid themselves (even with a fresh price)', () => {
    expect(evaluateBid({ ...live, currentPriceCents: 105_00, leaderUserId: 1 }, 1, 115_00, now)).toMatchObject({
      ok: false, reason: 'already_leader',
    });
  });

  it.each(['draft', 'scheduled', 'closed', 'cancelled'])('rejects when status is %s', (status) => {
    expect(evaluateBid({ ...live, status }, 1, 105_00, now)).toEqual({ ok: false, reason: 'not_live' });
  });

  it('rejects at or after ends_at', () => {
    expect(evaluateBid({ ...live, endsAt: now }, 1, 105_00, now)).toEqual({ ok: false, reason: 'ended' });
    expect(evaluateBid({ ...live, endsAt: at(-1) }, 1, 105_00, now)).toEqual({ ok: false, reason: 'ended' });
    expect(evaluateBid({ ...live, endsAt: null }, 1, 105_00, now)).toEqual({ ok: false, reason: 'ended' });
  });

  describe('anti-sniping', () => {
    it.each([
      [ANTI_SNIPE_MS - 1, true],
      [30_000, true],
      [1, true],
      [ANTI_SNIPE_MS, false],
      [ANTI_SNIPE_MS + 1, false],
    ])('%d ms left → extended: %s', (left, extended) => {
      const d = evaluateBid({ ...live, endsAt: at(left) }, 1, 105_00, now);
      expect(d).toMatchObject({ ok: true, newEndsAt: extended ? at(ANTI_SNIPE_MS) : null });
    });

    it('always extends to now + 2 min, never shortens', () => {
      const d = evaluateBid({ ...live, endsAt: at(90_000) }, 1, 105_00, now);
      expect(d.ok && d.newEndsAt!.getTime()).toBe(now.getTime() + ANTI_SNIPE_MS);
    });
  });
});
