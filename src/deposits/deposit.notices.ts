import { InlineKeyboard } from 'grammy';
import type { Api } from 'grammy';
import type { AuctionsService } from '../auctions/auctions.service';
import type { BotLogger } from '../bot/bot.deps';
import type { Notifier } from '../bot/notifier';
import { lotTitleHtml } from '../common/entities-html';
import { escapeHtml } from '../common/html';
import { messageLink } from '../common/message-link';
import { formatUsd } from '../common/money';
import { describeTelegramError } from '../common/telegram-errors';
import { fromDbId } from '../common/telegram-id';
import type { Deposit } from '../generated/prisma/client';
import { EDIT_PRIORITY, EditQueue } from '../live/edit-queue';
import { nextBidCents } from '../domain/pricing';
import type { RolledBackLead } from '../bidding/roll-back-lead';
import { bidCallbackData, leaderName } from '../render/control-message';
import { YOU_ARE_IN } from '../render/deposit-messages';
import type { PaymentResult, RefundResult } from './payments.service';

export interface DepositNoticesDeps {
  api: Api;
  notifier: Notifier;
  auctions: Pick<AuctionsService, 'liveAndUpcoming'>;
  queue: Pick<EditQueue, 'enqueue'>;
  groupChatId: number;
  adminIds: number[];
  logger: BotLogger;
}

/** Messages to users and admins about what happened to a deposit. Called once per actual change. */
export class DepositNotices {
  constructor(private readonly d: DepositNoticesDeps) {}

  /** A public or invite link to the auction group, if the bot can see one. */
  async groupLink(): Promise<string | null> {
    try {
      const chat = await this.d.api.getChat(this.d.groupChatId);
      return chat.username ? `https://t.me/${chat.username}` : (chat.invite_link ?? null);
    } catch (err) {
      this.d.logger.warn({ error: describeTelegramError(err) }, 'could not get the group link');
      return null;
    }
  }

  /** A button to the live lot, or else to the group. */
  async backToGroup(): Promise<InlineKeyboard | undefined> {
    const live = (await this.d.auctions.liveAndUpcoming()).find((a) => a.status === 'live' && a.chatId !== null && a.controlMessageId !== null);
    const lot = live && messageLink(fromDbId(live.chatId!), live.controlMessageId!);
    if (lot) return new InlineKeyboard().url('Go to the live lot', lot);
    const group = await this.groupLink();
    return group ? new InlineKeyboard().url('Go to the group', group) : undefined;
  }

  async paymentRecorded(r: PaymentResult): Promise<void> {
    const d = r.deposit;
    if (r.kind === 'activated') {
      await this.d.notifier.dmOne(fromDbId(d.userId), `${YOU_ARE_IN}\nYour ${d.amountStars} ⭐ deposit is active, you can bid now.`, {
        keyboard: await this.backToGroup(),
      });
    } else if (r.kind === 'unmatched') {
      await this.d.notifier.dmOne(
        fromDbId(d.userId),
        `We received ${d.amountStars} ⭐, but your invoice had expired or was already paid. An admin will look into it. Questions: /paysupport`,
      );
      await this.d.notifier.dm(
        this.d.adminIds,
        `⚠️ ${userLink(d)} paid ${d.amountStars} ⭐ for an invoice that had expired or was already paid.\n` +
          `To send it back: <code>/refund ${d.id}</code>`,
      );
    }
  }

  /** The price dropped: tell the group, so that people who had given up can bid again. */
  private async announceRollBack(lead: RolledBackLead): Promise<void> {
    if (lead.chatId === null) return;
    const next = nextBidCents(lead.priceCents, lead.bidStepPct);
    const price = `<b>${formatUsd(lead.priceCents)}</b>`;
    try {
      await this.d.api.sendMessage(
        fromDbId(lead.chatId),
        `The top bid on ${lotTitleHtml(lead)} was removed.\n\n` +
          (lead.newLeader ? `${escapeHtml(leaderName(lead.newLeader))} leads again at ${price}` : `Bidding starts again from ${price}`),
        {
          parse_mode: 'HTML',
          reply_markup: new InlineKeyboard().text(`Bid ${formatUsd(next)}`, bidCallbackData(lead.auctionId, next)),
          ...(lead.controlMessageId ? { reply_parameters: { message_id: lead.controlMessageId, allow_sending_without_reply: true } } : {}),
        },
      );
    } catch (err) {
      this.d.logger.warn({ auctionId: lead.auctionId, error: describeTelegramError(err) }, 'group notice about a removed bid failed');
    }
  }

  async refundFailed(d: Deposit): Promise<void> {
    await this.d.notifier.dm(
      this.d.adminIds,
      `⚠️ Refunding ${d.amountStars} ⭐ to ${userLink(d)} failed: ${escapeHtml(d.refundError ?? 'unknown error')}\n` +
        `To try again: <code>/refund_retry ${d.id}</code>`,
    );
  }

  async refundRecorded(r: RefundResult): Promise<void> {
    if (r.kind === 'refunded') {
      await this.d.notifier.dmOne(fromDbId(r.deposit.userId), `${r.deposit.amountStars} ⭐ refunded.`);
    }
    if (r.kind !== 'revoked') return;

    const { deposit: d, previous, rolledBack: lead } = r;
    // The group post first: it must stop showing the removed leader.
    if (lead?.chatId != null) this.d.queue.enqueue(fromDbId(lead.chatId), lead.auctionId, EDIT_PRIORITY.bid);
    if (lead) await this.announceRollBack(lead);
    const title = lead && `“${lotTitleHtml(lead)}”`;

    if (previous.status !== 'unmatched') {
      await this.d.notifier.dmOne(
        fromDbId(d.userId),
        `Your ${d.amountStars} ⭐ payment was refunded, so your deposit is no longer valid.` +
          (lead ? ` Your bids on ${title} no longer count.` : '') +
          ' To bid again, send /join.',
      );
    }
    if (lead?.newLeader?.hasStartedBot) {
      await this.d.notifier.dmOne(
        fromDbId(lead.newLeader.telegramId),
        `You’re leading ${title} again at <b>${formatUsd(lead.priceCents)}</b>: the bid above yours was removed.`,
      );
    }
    const effect =
      lead ? `They were leading lot #${lead.auctionId} ${title}. Their bids were removed; the price is now ${formatUsd(lead.priceCents)}.`
      : 'They can’t bid until they deposit again.';
    await this.d.notifier.dm(this.d.adminIds, `⚠️ ${userLink(d)} had their ${d.amountStars} ⭐ refunded outside the bot (e.g. by the App Store). ${effect}`);
  }
}

const userLink = (d: Deposit) => `<a href="tg://user?id=${d.userId}">User ${d.userId}</a>`;
