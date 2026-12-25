import { AuctionWithLeader } from '../auctions/auctions.service';
import { fromCents, toCents } from '../common/money';
import { BidRejection, evaluateBid } from '../domain/bidding';
import { DepositRejection, evaluateDepositGate } from '../domain/deposit-gate';
import { Prisma, User } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { withDeadlockRetry } from '../prisma/retry';
import type { TelegramUserLike, UsersService } from '../users/users.service';

export type BidResult =
  | {
      ok: true;
      auction: AuctionWithLeader;
      amountCents: number;
      bidder: User;
      /** Leader before this bid (to notify), if any. */
      previousLeader: User | null;
      extended: boolean;
    }
  | {
      ok: false;
      reason: BidRejection | DepositRejection | 'not_found';
      status?: string;
      currentCents?: number;
      nextCents?: number;
      /** backing_other: the lot the bidder already leads. */
      backingTitle?: string;
    };

interface LockedRow {
  status: string;
  current_price_usd: Prisma.Decimal | string;
  bid_step_pct: Prisma.Decimal | string;
  leader_user_id: number | bigint | null;
  ends_at: Date | null;
  bid_round: number | bigint;
}

interface LockedDeposit {
  id: string;
  status: string;
  backing_auction_id: number | bigint | null;
}

/**
 * Places a bid atomically. The auction row is locked with SELECT … FOR UPDATE for the whole
 * read-check-write, so concurrent presses are serialised: exactly one bid per price level
 * (UNIQUE(auction_id, round, amount_usd) backs this up at the DB level).
 *
 * The bidder's deposit is locked too, and moves with the lead: it backs this auction while they
 * lead, and is released when they're outbid. Lock order everywhere: auction, then deposits.
 */
export class BidService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async placeBid(auctionId: number, expectedCents: number, from: TelegramUserLike): Promise<BidResult> {
    const bidder = await this.users.upsertFromTelegram(from);
    return withDeadlockRetry(() => this.attempt(auctionId, expectedCents, bidder));
  }

  private async attempt(auctionId: number, expectedCents: number, bidder: User): Promise<BidResult> {
    try {
      return await this.prisma.$transaction(
        async (tx): Promise<BidResult> => {
          const [row] = await tx.$queryRaw<LockedRow[]>`
            SELECT status, current_price_usd, bid_step_pct, leader_user_id, ends_at, bid_round
            FROM auctions WHERE id = ${auctionId} FOR UPDATE`;
          if (!row) return { ok: false, reason: 'not_found' };

          const now = this.now();
          let depositId = '';
          const currentCents = toCents(row.current_price_usd);
          const leaderUserId = row.leader_user_id === null ? null : Number(row.leader_user_id);
          const decision = evaluateBid(
            {
              status: row.status,
              currentPriceCents: currentCents,
              bidStepPct: new Prisma.Decimal(row.bid_step_pct).toNumber(),
              leaderUserId,
              endsAt: row.ends_at,
            },
            bidder.id,
            expectedCents,
            now,
          );
          // Being too late or already leading matters more than the deposit; a moved price doesn't.
          if (decision.ok || decision.reason === 'price_moved') {
            const gate = await this.checkDeposit(tx, bidder, auctionId);
            if (!gate.ok) return gate;
            if (decision.ok) depositId = gate.depositId;
          }
          if (!decision.ok) {
            return { ok: false, reason: decision.reason, status: row.status, currentCents, nextCents: decision.nextCents };
          }

          await tx.bid.create({
            data: {
              auctionId,
              userId: bidder.id,
              depositId,
              round: Number(row.bid_round),
              bidderUsername: bidder.username,
              bidderFirstName: bidder.firstName,
              amountUsd: fromCents(decision.amountCents),
              extendedEndsAt: decision.newEndsAt,
              createdAt: now,
            },
          });
          await tx.deposit.updateMany({ where: { backingAuctionId: auctionId }, data: { backingAuctionId: null } });
          await tx.deposit.update({ where: { id: depositId }, data: { backingAuctionId: auctionId } });
          const auction = await tx.auction.update({
            where: { id: auctionId },
            data: {
              currentPriceUsd: fromCents(decision.amountCents),
              leaderUserId: bidder.id,
              bidCount: { increment: 1 },
              ...(decision.newEndsAt ? { endsAt: decision.newEndsAt, extensionCount: { increment: 1 } } : {}),
            },
            include: { leader: true, images: { orderBy: { position: 'asc' } } },
          });
          const previousLeader = leaderUserId === null ? null : await tx.user.findUnique({ where: { id: leaderUserId } });
          return { ok: true, auction, amountCents: decision.amountCents, bidder, previousLeader, extended: !!decision.newEndsAt };
        },
        { maxWait: 10_000, timeout: 15_000 },
      );
    } catch (err) {
      // Safety net: should be unreachable thanks to the row lock.
      if ((err as { code?: string }).code === 'P2002') return { ok: false, reason: 'price_moved' };
      throw err;
    }
  }

  private async checkDeposit(
    tx: Prisma.TransactionClient,
    bidder: User,
    auctionId: number,
  ): Promise<{ ok: true; depositId: string } | Extract<BidResult, { ok: false }>> {
    const [d] = await tx.$queryRaw<LockedDeposit[]>`
      SELECT id, status, backing_auction_id FROM deposits WHERE active_key = ${bidder.telegramId} FOR UPDATE`;
    const backing = d?.backing_auction_id == null ? null : Number(d.backing_auction_id);
    const reason = evaluateDepositGate(d ? { status: d.status, backingAuctionId: backing } : null, auctionId);
    if (reason === null) return { ok: true, depositId: d.id };
    if (reason === 'no_deposit') return { ok: false, reason };
    const other = await tx.auction.findUniqueOrThrow({ where: { id: backing! }, select: { title: true } });
    return { ok: false, reason, backingTitle: other.title };
  }
}
