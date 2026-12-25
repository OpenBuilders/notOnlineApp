import { randomUUID } from 'node:crypto';
import { canTransition } from '../domain/deposit-state';
import { Deposit, DepositStatus, Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { withDeadlockRetry } from '../prisma/retry';

export type DepositActor = 'system' | `user:${number}` | `admin:${number}`;

/** A status change plus the data that must be stored with it. */
export type DepositChange =
  | { to: 'active'; telegramPaymentChargeId: string; providerPaymentChargeId?: string }
  | { to: 'expired' }
  | { to: 'refund_pending' }
  | { to: 'refunded' }
  | { to: 'refund_failed'; error: string }
  | { to: 'forfeited' }
  | { to: 'revoked' };

export interface StarsCharge {
  telegramPaymentChargeId: string;
  providerPaymentChargeId?: string;
}

export type DepositRejection = 'not_found' | 'invalid_transition' | 'backing_lead' | 'unsold_lot';

export class DepositTransitionError extends Error {
  constructor(
    readonly reason: DepositRejection,
    readonly depositId: string,
    readonly from: DepositStatus | null,
    readonly to: DepositStatus,
  ) {
    super(`Deposit ${depositId}: ${from ?? 'missing'} → ${to} rejected (${reason})`);
  }
}

interface LockedDeposit {
  status: DepositStatus;
  backing_auction_id: number | bigint | null;
}

/**
 * Lots that ended with a winner but aren't marked as sold: they still count as unfinished. Lots without
 * bids, and lots from before deposits, have no winner deposit and are finished once closed.
 */
export const unsoldLots = { status: 'closed', winnerDepositId: { not: null } } satisfies Prisma.AuctionWhereInput;

/** The only place that creates deposits or changes their status. Each change is logged in deposit_events. */
export class DepositService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The user's pending or active deposit, if any (the DB allows at most one). */
  findOpen(telegramId: number): Promise<Deposit | null> {
    return this.prisma.deposit.findUnique({ where: { activeKey: BigInt(telegramId) } });
  }

  /** The user's pending or active deposit; creates a pending one if there is none. The user row must exist. */
  async getOrCreateOpen(telegramId: number, amountStars: number): Promise<Deposit> {
    const open = await this.findOpen(telegramId);
    if (open) return open;
    const now = this.now();
    try {
      return await withDeadlockRetry(() =>
        this.prisma.deposit.create({
          data: {
            id: randomUUID(),
            userId: BigInt(telegramId),
            amountStars,
            createdAt: now,
            events: { create: { toStatus: 'pending', reason: 'deposit created', actor: `user:${telegramId}`, createdAt: now } },
          },
        }),
      );
    } catch (err) {
      // Double tap on Join: the UNIQUE active_key let only one through, so use that one.
      const winner = (err as { code?: string }).code === 'P2002' ? await this.findOpen(telegramId) : null;
      if (winner) return winner;
      throw err;
    }
  }

  findByCharge(telegramPaymentChargeId: string): Promise<Deposit | null> {
    return this.prisma.deposit.findUnique({ where: { telegramPaymentChargeId } });
  }

  history(telegramId: bigint) {
    return this.prisma.deposit.findMany({
      where: { userId: telegramId },
      include: { wonAuctions: { where: { status: 'closed' }, select: { id: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
  }

  /** By full id or its first 8+ characters (admin lists show short ids). */
  async findByIdPrefix(prefix: string): Promise<Deposit | null | 'invalid' | 'ambiguous'> {
    if (!/^[0-9a-f-]{8,36}$/i.test(prefix)) return 'invalid';
    const found = await this.prisma.deposit.findMany({ where: { id: { startsWith: prefix.toLowerCase() } }, take: 2 });
    return found.length > 1 ? 'ambiguous' : (found[0] ?? null);
  }

  async summary(limit: number) {
    const groups = await this.prisma.deposit.groupBy({ by: ['status'], _count: true, _sum: { amountStars: true }, orderBy: { status: 'asc' } });
    const rows = (where: Prisma.DepositWhereInput) =>
      this.prisma.deposit.findMany({ where, include: { user: true, backingAuction: true }, orderBy: { updatedAt: 'desc' }, take: limit });
    return {
      byStatus: groups.map((g) => ({ status: g.status, count: g._count, stars: g._sum.amountStars ?? 0 })),
      backing: await rows({ backingAuctionId: { not: null } }),
      failed: await rows({ status: 'refund_failed' }),
      unmatched: await rows({ status: 'unmatched' }),
    };
  }

  /** Records Stars we received but can't credit to a pending deposit, so that an admin can refund them. */
  createUnmatched(telegramId: number, amountStars: number, charge: StarsCharge): Promise<Deposit> {
    const now = this.now();
    return withDeadlockRetry(() =>
      this.prisma.deposit.create({
        data: {
          id: randomUUID(),
          userId: BigInt(telegramId),
          amountStars,
          status: 'unmatched',
          telegramPaymentChargeId: charge.telegramPaymentChargeId,
          providerPaymentChargeId: charge.providerPaymentChargeId || null,
          paidAt: now,
          createdAt: now,
          events: { create: { toStatus: 'unmatched', reason: 'paid without a pending deposit', actor: 'system', createdAt: now } },
        },
      }),
    );
  }

  /**
   * Changes the status under a row lock and logs it, atomically. Pass `tx` to make it part of a
   * larger transaction (e.g. a refund that also removes a lead). Throws DepositTransitionError if it isn't allowed.
   */
  transition(
    id: string,
    change: DepositChange,
    by: { actor: DepositActor; reason: string },
    tx?: Prisma.TransactionClient,
  ): Promise<Deposit> {
    return tx
      ? this.apply(tx, id, change, by)
      : withDeadlockRetry(() => this.prisma.$transaction((t) => this.apply(t, id, change, by)));
  }

  private async apply(
    tx: Prisma.TransactionClient,
    id: string,
    change: DepositChange,
    by: { actor: DepositActor; reason: string },
  ): Promise<Deposit> {
    const [row] = await tx.$queryRaw<LockedDeposit[]>`
      SELECT status, backing_auction_id FROM deposits WHERE id = ${id} FOR UPDATE`;
    if (!row) throw new DepositTransitionError('not_found', id, null, change.to);
    if (!canTransition(row.status, change.to)) {
      throw new DepositTransitionError('invalid_transition', id, row.status, change.to);
    }
    // A deposit that backs a lead can't be withdrawn or forfeited.
    if ((change.to === 'refund_pending' || change.to === 'forfeited') && row.backing_auction_id !== null) {
      throw new DepositTransitionError('backing_lead', id, row.status, change.to);
    }

    // Closing a lot locks the winner's deposit too, so a win can't slip in after this check.
    if (row.status === 'active' && change.to === 'refund_pending' && (await tx.auction.count({ where: { ...unsoldLots, winnerDepositId: id } }))) {
      throw new DepositTransitionError('unsold_lot', id, row.status, change.to);
    }

    const now = this.now();
    const deposit = await tx.deposit.update({ where: { id }, data: { status: change.to, ...changeData(change, now) } });
    await tx.depositEvent.create({
      data: { depositId: id, fromStatus: row.status, toStatus: change.to, reason: by.reason, actor: by.actor, createdAt: now },
    });
    return deposit;
  }
}

function changeData(change: DepositChange, now: Date): Prisma.DepositUncheckedUpdateInput {
  switch (change.to) {
    case 'active':
      return {
        telegramPaymentChargeId: change.telegramPaymentChargeId,
        providerPaymentChargeId: change.providerPaymentChargeId || null,
        paidAt: now,
      };
    case 'refund_pending':
      return { refundAttempts: 0, refundError: null, nextRefundAt: null };
    case 'refunded':
      return { refundedAt: now, refundError: null };
    case 'refund_failed':
      return { refundError: change.error };
    case 'revoked':
      return { backingAuctionId: null };
    case 'expired':
    case 'forfeited':
      return {};
  }
}
