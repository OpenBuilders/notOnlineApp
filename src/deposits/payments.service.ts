import { RolledBackLead, rollBackLead } from '../bidding/roll-back-lead';
import { AuctionStatus, Deposit } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { withDeadlockRetry } from '../prisma/retry';
import type { TelegramUserLike, UsersService } from '../users/users.service';
import { DepositService, DepositTransitionError, StarsCharge, unsoldLots } from './deposit.service';

export interface ReceivedPayment extends StarsCharge {
  /** The deposit id we put in the invoice. */
  payload: string;
  amountStars: number;
}

export type PaymentResult = { kind: 'activated' | 'unmatched' | 'duplicate'; deposit: Deposit };

export type RefundResult =
  | { kind: 'unknown' | 'ignored' }
  /** Our own refund (withdrawal or /refund) went through. */
  | { kind: 'refunded'; deposit: Deposit }
  /** Taken back outside the bot, e.g. by the App Store. `rolledBack` is set if the user was leading a lot. */
  | { kind: 'revoked'; deposit: Deposit; previous: Deposit; rolledBack: RolledBackLead | null };

export type WithdrawResult =
  | { ok: true; deposit: Deposit }
  | { ok: false; reason: 'no_deposit' | 'not_paid' | 'refund_in_progress' | 'auction_live' }
  /** This lot has ended, but isn't marked as sold yet. */
  | { ok: false; reason: 'unsold_lot'; lotTitle: string };

/** What Telegram tells us about Stars, applied to deposits. Everything here is idempotent. */
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly deposits: DepositService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Null if the payment may go ahead, otherwise the message shown to the user. */
  async checkBeforePayment(telegramId: number, q: { payload: string; currency: string; amount: number }): Promise<string | null> {
    const d = await this.prisma.deposit.findUnique({ where: { id: q.payload } });
    if (!d) return 'This invoice is no longer valid. Send /join to get a new one.';
    if (d.userId !== BigInt(telegramId)) return 'This invoice was made for someone else. Send /join to get your own.';
    const open = await this.deposits.findOpen(telegramId);
    if (open?.status === 'active') return 'You already have an active deposit, no need to pay again.';
    if (d.status !== 'pending') return 'This invoice has expired. Send /join to get a new one.';
    if (q.currency !== 'XTR' || q.amount !== d.amountStars) return 'The amount doesn’t match. Send /join to get a new invoice.';
    return null;
  }

  /** Stars were received: activates the pending deposit, or records the payment as unmatched for an admin. */
  async recordPayment(from: TelegramUserLike, p: ReceivedPayment): Promise<PaymentResult> {
    const known = await this.deposits.findByCharge(p.telegramPaymentChargeId);
    if (known) return { kind: 'duplicate', deposit: known };
    await this.users.upsertFromTelegram(from);
    try {
      const d = await this.prisma.deposit.findUnique({ where: { id: p.payload } });
      // Checked before the payment too, but this is what decides who gets access.
      if (d?.status === 'pending' && d.userId === BigInt(from.id) && d.amountStars === p.amountStars) {
        try {
          const deposit = await this.deposits.transition(
            d.id,
            { to: 'active', telegramPaymentChargeId: p.telegramPaymentChargeId, providerPaymentChargeId: p.providerPaymentChargeId },
            { actor: 'system', reason: 'payment received' },
          );
          return { kind: 'activated', deposit };
        } catch (err) {
          // Expired or paid by another charge in between: fall through.
          if (!(err instanceof DepositTransitionError)) throw err;
        }
      }
      return { kind: 'unmatched', deposit: await this.deposits.createUnmatched(from.id, p.amountStars, p) };
    } catch (err) {
      // The same charge was recorded concurrently (UNIQUE telegram_payment_charge_id).
      const deposit = (err as { code?: string }).code === 'P2002' ? await this.deposits.findByCharge(p.telegramPaymentChargeId) : null;
      if (deposit) return { kind: 'duplicate', deposit };
      throw err;
    }
  }

  /** The Stars of a charge went back to the user: either our own refund, or one made outside the bot. */
  async recordRefund(telegramPaymentChargeId: string): Promise<RefundResult> {
    for (;;) {
      const seen = await this.deposits.findByCharge(telegramPaymentChargeId);
      if (!seen) return { kind: 'unknown' };
      const result = await withDeadlockRetry(() =>
        this.prisma.$transaction(async (tx): Promise<RefundResult | 'changed'> => {
          // Same lock order as a bid: auction first, then the deposit.
          if (seen.backingAuctionId !== null) await tx.$queryRaw`SELECT id FROM auctions WHERE id = ${seen.backingAuctionId} FOR UPDATE`;
          const [row] = await tx.$queryRaw<{ status: string; backing_auction_id: number | bigint | null }[]>`
            SELECT status, backing_auction_id FROM deposits WHERE id = ${seen.id} FOR UPDATE`;
          const backing = row.backing_auction_id === null ? null : Number(row.backing_auction_id);
          if (row.status !== seen.status || backing !== seen.backingAuctionId) return 'changed';

          if (seen.status === 'refunded' || seen.status === 'revoked') return { kind: 'ignored' };
          if (seen.status === 'refund_pending' || seen.status === 'refund_failed') {
            const by = { actor: 'system', reason: 'refund confirmed by Telegram' } as const;
            return { kind: 'refunded', deposit: await this.deposits.transition(seen.id, { to: 'refunded' }, by, tx) };
          }
          const by = { actor: 'system', reason: 'Stars refunded outside the bot' } as const;
          const deposit = await this.deposits.transition(seen.id, { to: 'revoked' }, by, tx);
          if (backing === null) return { kind: 'revoked', deposit, previous: seen, rolledBack: null };
          const user = await tx.user.findUniqueOrThrow({ where: { telegramId: seen.userId }, select: { id: true } });
          return { kind: 'revoked', deposit, previous: seen, rolledBack: await rollBackLead(tx, backing, user.id, this.now()) };
        }),
      );
      if (result !== 'changed') return result;
    }
  }

  /** /withdraw: only a paid deposit, and only when every auction is finished: none live, none waiting for /sold. The refund worker does the rest. */
  async withdraw(telegramId: number): Promise<WithdrawResult> {
    const d = await this.deposits.findOpen(telegramId);
    if (d?.status !== 'active') {
      const refunding = await this.prisma.deposit.count({
        where: { userId: BigInt(telegramId), status: { in: ['refund_pending', 'refund_failed'] } },
      });
      return { ok: false, reason: refunding ? 'refund_in_progress' : d ? 'not_paid' : 'no_deposit' };
    }
    // One query, so a lot that closes right now is seen either as live or as unsold.
    const [open] = await this.prisma.auction.findMany({
      where: { OR: [{ status: AuctionStatus.live }, unsoldLots] },
      orderBy: [{ status: 'asc' }, { endsAt: 'asc' }],
      take: 1,
      select: { status: true, title: true },
    });
    if (open?.status === AuctionStatus.live) return { ok: false, reason: 'auction_live' };
    if (open) return { ok: false, reason: 'unsold_lot', lotTitle: open.title };
    try {
      const deposit = await this.deposits.transition(d.id, { to: 'refund_pending' }, { actor: `user:${telegramId}`, reason: '/withdraw' });
      return { ok: true, deposit };
    } catch (err) {
      if (!(err instanceof DepositTransitionError)) throw err;
      if (err.reason === 'unsold_lot') return this.withdraw(telegramId); // just won: the check above explains it
      if (err.reason === 'backing_lead') return { ok: false, reason: 'auction_live' };
      return { ok: false, reason: err.from === 'refund_pending' ? 'refund_in_progress' : 'no_deposit' };
    }
  }
}
