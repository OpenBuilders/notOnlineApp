import type { Api } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { randomFinishedGif } from '../common/gifs';
import { escapeHtml } from '../common/html';
import { messageLink } from '../common/message-link';
import { formatUsd, toCents } from '../common/money';
import { describeTelegramError } from '../common/telegram-errors';
import { fromDbId } from '../common/telegram-id';
import { AuctionStatus } from '../generated/prisma/client';
import type { BotLogger } from '../bot/bot.deps';
import type { Notifier } from '../bot/notifier';
import { countedBid } from '../bidding/roll-back-lead';
import type { PrismaService } from '../prisma/prisma.service';
import { withDeadlockRetry } from '../prisma/retry';
import { EMOJI_DIVIDER, EMOJI_LEADER, EMOJI_PRICE, EMOJI_TIMER, leaderName } from '../render/control-message';
import { EDIT_PRIORITY, EditQueue } from './edit-queue';
import { lotTitleHtml } from '../common/entities-html';

export interface CloserDeps {
  prisma: PrismaService;
  api: Api;
  queue: Pick<EditQueue, 'enqueue'>;
  notifier: Notifier;
  adminIds: number[];
  logger: BotLogger;
  now?: () => Date;
}

/** Announcements for lots closed longer ago than this are no longer retried. */
const ANNOUNCE_RETRY_WINDOW_MS = 24 * 3_600_000;
const BATCH = 20;

/**
 * Closes live lots at ends_at and announces the result.
 *
 * Closing locks the row and re-checks ends_at, so a last-second bid that extended the
 * deadline (anti-sniping) wins over the closer, never the other way round.
 * Announcing (group reply → winner DM → admin summary) is retried until the group reply
 * succeeds (result_message_id set) — also after a restart.
 */
export class Closer {
  private readonly now: () => Date;
  private readonly announceFailures = new Set<number>();

  constructor(private readonly d: CloserDeps) {
    this.now = d.now ?? (() => new Date());
  }

  async runOnce(): Promise<number> {
    const now = this.now();
    const due = await this.d.prisma.auction.findMany({
      where: { status: AuctionStatus.live, endsAt: { lte: now } },
      orderBy: { endsAt: 'asc' },
      take: BATCH,
      select: { id: true },
    });
    let closed = 0;
    for (const { id } of due) if (await this.close(id)) closed++;

    const unannounced = await this.d.prisma.auction.findMany({
      where: {
        status: { in: [AuctionStatus.closed, AuctionStatus.sold] },
        resultMessageId: null,
        chatId: { not: null },
        closedAt: { gt: new Date(now.getTime() - ANNOUNCE_RETRY_WINDOW_MS) },
      },
      take: BATCH,
      select: { id: true },
    });
    for (const { id } of unannounced) await this.announce(id);
    return closed;
  }

  private async close(id: number): Promise<boolean> {
    const now = this.now();
    const closed = await withDeadlockRetry(() => this.d.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ status: string; ends_at: Date | null }[]>`
        SELECT status, ends_at FROM auctions WHERE id = ${id} FOR UPDATE`;
      if (!row || row.status !== AuctionStatus.live || !row.ends_at || row.ends_at.getTime() > now.getTime()) return false;
      const deposit = await tx.deposit.findUnique({ where: { backingAuctionId: id }, select: { id: true } });
      // Leaders from before deposits existed have none.
      await tx.auction.update({ where: { id }, data: { status: AuctionStatus.closed, closedAt: now, winnerDepositId: deposit?.id ?? null } });
      // The winner can go on bidding with it, but winnerDepositId marks the lot as unfinished until /sold.
      if (deposit) await tx.deposit.update({ where: { id: deposit.id }, data: { backingAuctionId: null } });
      return true;
    }));
    if (!closed) return false;

    const a = await this.d.prisma.auction.findUniqueOrThrow({ where: { id }, include: { leader: true } });
    this.d.logger.info(
      { auctionId: id, winnerUserId: a.leaderUserId, priceUsd: a.currentPriceUsd.toString(), bids: a.bidCount },
      'auction closed',
    );
    // Final control-message edit (winner + price, no button) — highest priority in the queue.
    if (a.chatId !== null) this.d.queue.enqueue(fromDbId(a.chatId), id, EDIT_PRIORITY.final);
    return true;
  }

  private async announce(id: number): Promise<void> {
    const { prisma, api, logger, notifier } = this.d;
    const a = await prisma.auction.findUniqueOrThrow({ where: { id }, include: { leader: true, createdBy: true } });
    if (a.resultMessageId !== null || a.chatId === null) return;
    const chatId = fromDbId(a.chatId);
    const title = lotTitleHtml(a);
    const price = formatUsd(toCents(a.currentPriceUsd));
    const winner = a.bidCount > 0 ? a.leader : null;
    const next = winner ? await this.nextLot(id) : null;

    let resultMessageId: number;
    try {
      const msg = await api.sendAnimation(chatId, randomFinishedGif(), {
        caption: winner
          ? renderWinnerCaption(title, escapeHtml(leaderName(winner)), price, a.bidCount, next && lotTitleHtml(next))
          : `🏁 “${title}” closed without bids.`,
        parse_mode: 'HTML',
        ...(a.controlMessageId ? { reply_parameters: { message_id: a.controlMessageId, allow_sending_without_reply: true } } : {}),
      });
      resultMessageId = msg.message_id;
    } catch (err) {
      logger.error({ auctionId: id, error: describeTelegramError(err) }, 'result announcement failed; will retry');
      if (!this.announceFailures.has(id)) {
        this.announceFailures.add(id);
        await notifier.dm(this.adminTargets(a), `⚠️ Lot #${a.id} “${title}” closed, but I couldn’t post the result in the group (${escapeHtml(describeTelegramError(err))}). I’ll keep retrying.`);
      }
      return;
    }
    // Conditional: never announce twice even if two ticks overlapped.
    const claimed = await prisma.auction.updateMany({ where: { id, resultMessageId: null }, data: { resultMessageId } });
    if (claimed.count !== 1) return;
    this.announceFailures.delete(id);

    let winnerDm: 'ok' | 'not_started' | 'forbidden' | 'failed' | null = null;
    if (winner) {
      if (!winner.hasStartedBot) {
        winnerDm = 'not_started';
      } else {
        const deposit = a.winnerDepositId ? await prisma.deposit.findFirst({ where: { id: a.winnerDepositId, status: 'active' } }) : null;
        const link = a.controlMessageId ? messageLink(chatId, a.controlMessageId) : null;
        winnerDm = await notifier.dmOne(
          fromDbId(winner.telegramId),
          `🎉 You won “${title}” for <b>${price}</b>!\nAn admin will contact you about payment and delivery.` +
            (deposit ? `\n\nYour ${deposit.amountStars} ⭐ deposit stays active, so you can keep bidding. You can withdraw it once the sale is completed.` : ''),
          link ? { keyboard: new InlineKeyboard().url('View lot', link) } : {},
        );
      }
    }

    const soldHint = a.winnerDepositId && a.status === AuctionStatus.closed ? `\n\n💳 When the sale is completed, send <code>/sold ${a.id}</code>. Until then nobody can withdraw their deposit.` : '';
    await notifier.dm(this.adminTargets(a), (await this.adminSummary(a.id, winner?.id ?? null, title, price, winnerDm)) + soldHint);
  }

  /** The lot that comes next in the series: the soonest scheduled one, else the oldest draft. */
  private async nextLot(id: number): Promise<{ title: string; description: string | null } | null> {
    const select = { title: true, description: true } as const;
    return (
      (await this.d.prisma.auction.findFirst({
        where: { status: AuctionStatus.scheduled, id: { not: id } },
        orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
        select,
      })) ??
      (await this.d.prisma.auction.findFirst({ where: { status: AuctionStatus.draft }, orderBy: { id: 'asc' }, select }))
    );
  }

  private adminTargets(a: { createdBy: { telegramId: bigint } | null }): number[] {
    return a.createdBy ? [fromDbId(a.createdBy.telegramId)] : this.d.adminIds;
  }

  /** Winner + runner-ups from the immutable bid ledger, for contacting / manual fallback. */
  private async adminSummary(id: number, winnerId: number | null, title: string, price: string, winnerDm: string | null): Promise<string> {
    const bids = await this.d.prisma.bid.findMany({
      where: { auctionId: id, ...countedBid },
      orderBy: [{ amountUsd: 'desc' }, { id: 'desc' }],
      include: { user: true },
    });
    const winning = bids.find((b) => b.userId === winnerId);
    if (!winning) return `🏁 Lot #${id} “${title}” closed without bids.`;
    const who = (b: (typeof bids)[number]) => {
      const name = escapeHtml(b.bidderUsername ? `@${b.bidderUsername}` : b.bidderFirstName);
      return `<a href="tg://user?id=${b.user.telegramId}">${name}</a> (id ${b.user.telegramId})`;
    };
    const distinctUsers = new Set(bids.map((b) => b.userId)).size;
    const lines = [
      `🏁 Lot #${id} “${title}” closed.`,
      `${EMOJI_LEADER} Winner: ${who(winning)} — <b>${price}</b>`,
      `🔨 ${bids.length} ${bids.length === 1 ? 'bid' : 'bids'} from ${distinctUsers} ${distinctUsers === 1 ? 'bidder' : 'bidders'}.`,
    ];
    const runnerUps: string[] = [];
    const seen = new Set([winning.userId]);
    for (const b of bids) {
      if (seen.has(b.userId)) continue;
      seen.add(b.userId);
      runnerUps.push(`${runnerUps.length + 2}. ${who(b)} — ${formatUsd(toCents(b.amountUsd))}`);
      if (runnerUps.length === 3) break;
    }
    if (runnerUps.length) lines.push('', 'Runner-ups (best bid each):', ...runnerUps);
    if (winnerDm === 'not_started' || winnerDm === 'forbidden') {
      lines.push('', '⚠️ I couldn’t message the winner (they haven’t started the bot or blocked it). Please contact them directly.');
    } else if (winnerDm === 'failed') {
      lines.push('', '⚠️ Sending the winner their DM failed. Please contact them directly.');
    } else if (winnerDm === 'ok') {
      lines.push('', '✉️ The winner has been told an admin will contact them.');
    }
    return lines.join('\n');
  }
}

/** Group announcement for a sold lot. All arguments are already HTML-escaped. */
export function renderWinnerCaption(title: string, winner: string, price: string, bids: number, nextTitle: string | null): string {
  const lines = [
    title,
    '',
    `<blockquote>${EMOJI_PRICE} Winning bid: <b>${price}</b>`,
    `${EMOJI_LEADER} Winner: ${winner}`,
    `${EMOJI_TIMER} Total bids: ${bids}</blockquote>`,
    '',
    `Congrats, ${winner}! We’d love to hear the first thing you make on it`,
    '',
    'And thanks to everyone who took part',
  ];
  if (nextTitle) lines.push('', EMOJI_DIVIDER, '', `Next up: ${nextTitle}`, '', 'We’ll announce the start time here soon');
  return lines.join('\n');
}
