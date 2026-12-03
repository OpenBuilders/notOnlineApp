import { AuctionWithLeader } from '../auctions/auctions.service';
import { fromCents, toCents } from '../common/money';
import { BidRejection, evaluateBid } from '../domain/bidding';
import { Prisma, User } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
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
  | { ok: false; reason: BidRejection | 'not_found'; status?: string; currentCents?: number; nextCents?: number };

interface LockedRow {
  status: string;
  current_price_usd: Prisma.Decimal | string;
  bid_step_pct: Prisma.Decimal | string;
  leader_user_id: number | bigint | null;
  ends_at: Date | null;
}

/**
 * Places a bid atomically. The auction row is locked with SELECT … FOR UPDATE for the whole
 * read-check-write, so concurrent presses are serialised: exactly one bid per price level
 * (UNIQUE(auction_id, amount_usd) backs this up at the DB level).
 */
export class BidService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async placeBid(auctionId: number, expectedCents: number, from: TelegramUserLike): Promise<BidResult> {
    const bidder = await this.users.upsertFromTelegram(from);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.attempt(auctionId, expectedCents, bidder);
      } catch (err) {
        // P2034: deadlock / write conflict — the row lock makes this unlikely; retry briefly.
        if ((err as { code?: string }).code === 'P2034' && attempt < 3) continue;
        throw err;
      }
    }
  }

  private async attempt(auctionId: number, expectedCents: number, bidder: User): Promise<BidResult> {
    try {
      return await this.prisma.$transaction(
        async (tx): Promise<BidResult> => {
          const [row] = await tx.$queryRaw<LockedRow[]>`
            SELECT status, current_price_usd, bid_step_pct, leader_user_id, ends_at
            FROM auctions WHERE id = ${auctionId} FOR UPDATE`;
          if (!row) return { ok: false, reason: 'not_found' };

          const now = this.now();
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
          if (!decision.ok) {
            return { ok: false, reason: decision.reason, status: row.status, currentCents, nextCents: decision.nextCents };
          }

          await tx.bid.create({
            data: {
              auctionId,
              userId: bidder.id,
              bidderUsername: bidder.username,
              bidderFirstName: bidder.firstName,
              amountUsd: fromCents(decision.amountCents),
              extendedEndsAt: decision.newEndsAt,
              createdAt: now,
            },
          });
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
}
