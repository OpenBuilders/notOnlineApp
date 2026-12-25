import { fromCents, toCents } from '../common/money';
import { ANTI_SNIPE_MS } from '../domain/bidding';
import { Prisma } from '../generated/prisma/client';

/** Bids that still count: those from before deposits, and those whose Stars weren't refunded by the app store. */
export const countedBid = {
  OR: [{ depositId: null }, { deposit: { status: { not: 'revoked' } } }],
} satisfies Prisma.BidWhereInput;

export interface RolledBackLead {
  auctionId: number;
  title: string;
  description: string | null;
  chatId: bigint | null;
  priceCents: number;
  bidStepPct: number;
  controlMessageId: number | null;
  newLeader: { telegramId: bigint; hasStartedBot: boolean; username: string | null; firstName: string } | null;
}

/**
 * Removes a leader whose deposit was just revoked. The best remaining bid takes over, if that bidder's
 * deposit is still active and not backing another lot; otherwise the lot goes back to its start price.
 * Like a last-minute bid, this leaves at least 2 minutes to react. Otherwise someone could scare others
 * off with a high bid from a second account, have it refunded at the end and win at their own low price.
 * Bids aren't touched: a new bid_round lets the same amounts be bid again.
 * The caller holds the auction row lock and has already revoked the deposit.
 */
export async function rollBackLead(tx: Prisma.TransactionClient, auctionId: number, revokedUserId: number, now: Date): Promise<RolledBackLead> {
  const [next] = await tx.$queryRaw<{ user_id: number | bigint; deposit_id: string | null; amount_usd: Prisma.Decimal | string }[]>`
    SELECT b.user_id, b.deposit_id, b.amount_usd
    FROM bids b LEFT JOIN deposits d ON d.id = b.deposit_id
    WHERE b.auction_id = ${auctionId} AND b.user_id <> ${revokedUserId}
      AND (b.deposit_id IS NULL OR (d.status = 'active' AND d.backing_auction_id IS NULL))
    ORDER BY b.amount_usd DESC, b.id DESC LIMIT 1 FOR UPDATE`;
  const { startPriceUsd, endsAt } = await tx.auction.findUniqueOrThrow({ where: { id: auctionId }, select: { startPriceUsd: true, endsAt: true } });
  const priceCents = toCents(next ? next.amount_usd : startPriceUsd);
  const bidCount = next ? await tx.bid.count({ where: { auctionId, userId: { not: revokedUserId }, ...countedBid } }) : 0;

  const msLeft = endsAt ? endsAt.getTime() - now.getTime() : 0;
  const extend = msLeft > 0 && msLeft < ANTI_SNIPE_MS;

  if (next?.deposit_id) await tx.deposit.update({ where: { id: next.deposit_id }, data: { backingAuctionId: auctionId } });
  const a = await tx.auction.update({
    where: { id: auctionId },
    data: {
      leaderUserId: next ? Number(next.user_id) : null,
      currentPriceUsd: fromCents(priceCents),
      bidCount,
      bidRound: { increment: 1 },
      ...(extend ? { endsAt: new Date(now.getTime() + ANTI_SNIPE_MS), extensionCount: { increment: 1 } } : {}),
    },
    include: { leader: true },
  });
  return { auctionId, title: a.title, description: a.description, chatId: a.chatId, priceCents, bidStepPct: a.bidStepPct.toNumber(), controlMessageId: a.controlMessageId, newLeader: a.leader };
}
