import { nextBidCents } from './pricing';

/** A bid in the last 2 minutes pushes ends_at to now + 2 minutes. */
export const ANTI_SNIPE_MS = 2 * 60_000;

/** The auction fields a bid decision depends on (read under row lock). */
export interface BidState {
  status: string;
  currentPriceCents: number;
  bidStepPct: number;
  leaderUserId: number | null;
  endsAt: Date | null;
}

export type BidRejection = 'not_live' | 'ended' | 'already_leader' | 'price_moved';

export type BidDecision =
  | { ok: true; amountCents: number; newEndsAt: Date | null }
  | { ok: false; reason: BidRejection; nextCents?: number };

/**
 * Pure bid validation. `expectedCents` is the price the bidder saw on the button; if the price
 * has moved since, the bid is rejected rather than placed at a price they didn't choose.
 */
export function evaluateBid(s: BidState, bidderUserId: number, expectedCents: number, now: Date): BidDecision {
  if (s.status !== 'live') return { ok: false, reason: 'not_live' };
  if (!s.endsAt || s.endsAt.getTime() <= now.getTime()) return { ok: false, reason: 'ended' };
  const next = nextBidCents(s.currentPriceCents, s.bidStepPct);
  if (s.leaderUserId === bidderUserId) return { ok: false, reason: 'already_leader', nextCents: next };
  if (expectedCents !== next) return { ok: false, reason: 'price_moved', nextCents: next };
  const remaining = s.endsAt.getTime() - now.getTime();
  return {
    ok: true,
    amountCents: next,
    newEndsAt: remaining < ANTI_SNIPE_MS ? new Date(now.getTime() + ANTI_SNIPE_MS) : null,
  };
}
