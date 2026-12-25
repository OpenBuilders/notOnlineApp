import type { Api } from 'grammy';
import { describeTelegramError, retryAfterSeconds } from '../common/telegram-errors';
import { fromDbId } from '../common/telegram-id';
import type { BotLogger } from '../bot/bot.deps';
import type { Deposit } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { DepositNotices } from './deposit.notices';
import { DepositService, DepositTransitionError } from './deposit.service';
import type { PaymentsService } from './payments.service';

export const PENDING_TTL_MS = 24 * 3_600_000;
export const MAX_REFUND_ATTEMPTS = 3;
/** Wait after the 1st and 2nd failed refund attempt. */
export const REFUND_BACKOFF_MS = [30_000, 2 * 60_000];
export const LEDGER_INTERVAL_MS = 5 * 60_000;
const LEDGER_PAGE = 100;
/** Per tick, so a long history doesn't hold up the countdowns after a restart. */
const LEDGER_PAGES_PER_TICK = 5;
const BATCH = 20;

export interface DepositWorkerDeps {
  prisma: PrismaService;
  api: Api;
  deposits: DepositService;
  payments: PaymentsService;
  notices: DepositNotices;
  logger: BotLogger;
  now: () => Date;
}

/** Background jobs for deposits. All state is in the DB, so a restart picks up where it stopped. */
export class DepositWorker {
  private ledgerOffset = 0;
  private ledgerDueAt = 0;

  constructor(private readonly d: DepositWorkerDeps) {}

  /** Unpaid deposits older than 24h → expired. */
  async expirePending(): Promise<void> {
    const old = await this.d.prisma.deposit.findMany({
      where: { status: 'pending', createdAt: { lt: new Date(this.d.now().getTime() - PENDING_TTL_MS) } },
      take: BATCH,
      select: { id: true },
    });
    for (const { id } of old) {
      try {
        await this.d.deposits.transition(id, { to: 'expired' }, { actor: 'system', reason: 'not paid within 24h' });
      } catch (err) {
        if (!(err instanceof DepositTransitionError)) throw err; // paid in the meantime
      }
    }
  }

  /** refund_pending → refundStarPayment → refunded, or refund_failed after 3 attempts. */
  async processRefunds(): Promise<void> {
    const due = await this.d.prisma.deposit.findMany({
      where: { status: 'refund_pending', OR: [{ nextRefundAt: null }, { nextRefundAt: { lte: this.d.now() } }] },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
    });
    for (const deposit of due) await this.refund(deposit);
  }

  private async refund(d: Deposit): Promise<void> {
    try {
      await this.d.api.refundStarPayment(fromDbId(d.userId), d.telegramPaymentChargeId!);
    } catch (err) {
      // Refunded before a crash or a lost response: that's a success.
      if (!/CHARGE_ALREADY_REFUNDED/i.test(describeTelegramError(err))) return this.refundFailed(d, err);
    }
    this.d.logger.info({ depositId: d.id }, 'deposit refunded');
    // Shared with the refunded_payment message Telegram sends, so the user is told once.
    await this.applyRefund(d.telegramPaymentChargeId!);
  }

  private async refundFailed(d: Deposit, err: unknown): Promise<void> {
    const { prisma, deposits, logger, notices } = this.d;
    const error = describeTelegramError(err);
    const waitMs = (retryAfterSeconds(err) ?? 0) * 1000;
    // Being rate-limited says nothing about this refund, so it isn't counted as an attempt.
    const attempts = d.refundAttempts + (waitMs ? 0 : 1);
    logger.warn({ depositId: d.id, attempts, error }, 'refund failed');
    const nextRefundAt = new Date(this.d.now().getTime() + (waitMs || REFUND_BACKOFF_MS[attempts - 1] || 0));
    await prisma.deposit.updateMany({
      where: { id: d.id, status: 'refund_pending' },
      data: { refundAttempts: attempts, refundError: error, nextRefundAt },
    });
    if (attempts < MAX_REFUND_ATTEMPTS) return;
    try {
      const failed = await deposits.transition(d.id, { to: 'refund_failed', error }, { actor: 'system', reason: `${attempts} attempts failed` });
      await notices.refundFailed(failed);
    } catch (e) {
      if (!(e instanceof DepositTransitionError)) throw e; // Telegram confirmed the refund after all
    }
  }

  /** Applies a refund seen in a refunded_payment message or in the transaction list. */
  async applyRefund(telegramPaymentChargeId: string): Promise<void> {
    const r = await this.d.payments.recordRefund(telegramPaymentChargeId);
    if (r.kind === 'unknown') this.d.logger.info({ telegramPaymentChargeId }, 'outgoing Stars transaction without a deposit');
    if (r.kind === 'revoked') this.d.logger.warn({ depositId: r.deposit.id, was: r.previous.status }, 'deposit revoked: Stars refunded outside the bot');
    await this.d.notices.refundRecorded(r);
  }

  /**
   * Reads new entries of the bot's Star transactions: a safety net for payments and refunds whose
   * message never reached us. Oldest first, so an offset is enough; a restart re-reads everything,
   * which is harmless because known charges are skipped.
   */
  async syncLedger(): Promise<void> {
    const now = this.d.now().getTime();
    if (now < this.ledgerDueAt) return;
    this.ledgerDueAt = now + LEDGER_INTERVAL_MS;
    for (let page = 0; page < LEDGER_PAGES_PER_TICK; page++) {
      const { transactions } = await this.d.api.getStarTransactions({ offset: this.ledgerOffset, limit: LEDGER_PAGE });
      const rows = await this.d.prisma.deposit.findMany({
        where: { telegramPaymentChargeId: { in: transactions.map((t) => t.id) } },
        select: { telegramPaymentChargeId: true, status: true },
      });
      const status = new Map(rows.map((r) => [r.telegramPaymentChargeId, r.status]));
      for (const t of transactions) {
        const known = status.get(t.id);
        if (t.source?.type === 'user' && t.source.invoice_payload !== undefined && !known) {
          const result = await this.d.payments.recordPayment(t.source.user, {
            payload: t.source.invoice_payload,
            amountStars: t.amount,
            telegramPaymentChargeId: t.id,
          });
          await this.d.notices.paymentRecorded(result);
        } else if (!t.source && known !== 'refunded' && known !== 'revoked') {
          // Outgoing with the id of a payment = its refund. The receiver isn't checked: Telegram doesn't
          // say how it describes an app store refund. Other outgoing transactions match no deposit.
          await this.applyRefund(t.id);
        }
        this.ledgerOffset++;
      }
      if (transactions.length < LEDGER_PAGE) return;
    }
    this.ledgerDueAt = 0; // more to read: continue on the next tick
  }
}
