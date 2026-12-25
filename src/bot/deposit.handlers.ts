import type { Bot, Composer } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { lotTitleHtml } from '../common/entities-html';
import { escapeHtml } from '../common/html';
import { formatRemaining } from '../domain/format';
import { buyStarsKeyboard, depositText, introText, JOIN_CALLBACK, paySupportText, termsText, YOU_ARE_IN } from '../render/deposit-messages';
import type { BotContext, PrivateContext } from './bot.context';
import type { BotDeps } from './bot.deps';
import { isGroupMember } from './membership';

const html = { parse_mode: 'HTML' as const, link_preview_options: { is_disabled: true } };

/** Telegram waits at most 10s for the answer, and only takes the Stars after ok=true. */
export function registerPreCheckout(bot: Bot<BotContext>, deps: BotDeps): void {
  bot.on('pre_checkout_query', async (ctx) => {
    const q = ctx.preCheckoutQuery;
    let problem: string | null;
    try {
      problem = await deps.payments.checkBeforePayment(ctx.from.id, {
        payload: q.invoice_payload,
        currency: q.currency,
        amount: q.total_amount,
      });
    } catch (err) {
      deps.logger.error({ telegramId: ctx.from.id, err }, 'pre-checkout check failed');
      problem = 'Something went wrong. You haven’t been charged, please try again.';
    }
    await (problem ? ctx.answerPreCheckoutQuery(false, problem) : ctx.answerPreCheckoutQuery(true));
  });
}

/** Everything a user does with their deposit, in the private chat. */
export function registerDepositHandlers(pm: Composer<PrivateContext>, deps: BotDeps): void {
  const { payments, deposits, notices, depositStars, starsPurchaseUrl } = deps;

  async function startDeposit(ctx: BotContext): Promise<void> {
    const user = ctx.from!;
    if ((await deposits.findOpen(user.id))?.status === 'active') {
      await ctx.reply(YOU_ARE_IN, { reply_markup: await notices.backToGroup() });
      return;
    }
    let member: boolean;
    try {
      member = await isGroupMember(ctx.api, deps.groupChatId, user.id);
    } catch (err) {
      deps.logger.warn({ telegramId: user.id, err }, 'membership check failed');
      await ctx.reply('I couldn’t check your group membership. Please try again.');
      return;
    }
    if (!member) {
      const link = await notices.groupLink();
      await ctx.reply('Join the group first, then send /join again.', {
        reply_markup: link ? new InlineKeyboard().url('Join the group', link) : undefined,
      });
      return;
    }
    const deposit = await deposits.getOrCreateOpen(user.id, depositStars);
    if (deposit.status === 'active') {
      await ctx.reply(YOU_ARE_IN, { reply_markup: await notices.backToGroup() });
      return;
    }
    await ctx.reply(depositText(deposit.amountStars, starsPurchaseUrl), { ...html, reply_markup: buyStarsKeyboard(starsPurchaseUrl) });
    // start_parameter: a forwarded copy links to the bot instead of letting someone else pay this invoice.
    await ctx.replyWithInvoice(
      'Bidding deposit',
      'Refundable deposit that lets you bid in all auctions.',
      deposit.id,
      'XTR',
      [{ label: 'Bidding deposit', amount: deposit.amountStars }],
      { provider_token: '', start_parameter: 'join' },
    );
  }

  pm.on('message:successful_payment', async (ctx) => {
    const p = ctx.message.successful_payment;
    const r = await payments.recordPayment(ctx.from, {
      payload: p.invoice_payload,
      amountStars: p.total_amount,
      telegramPaymentChargeId: p.telegram_payment_charge_id,
      providerPaymentChargeId: p.provider_payment_charge_id,
    });
    deps.logger.info({ depositId: r.deposit.id, telegramId: ctx.from.id, result: r.kind }, 'Stars payment received');
    await notices.paymentRecorded(r);
  });

  pm.on('message:refunded_payment', (ctx) => deps.depositWorker.applyRefund(ctx.message.refunded_payment.telegram_payment_charge_id));

  pm.command('start', async (ctx, next) => {
    if (ctx.match.trim() === 'join') return startDeposit(ctx);
    if (deps.adminIds.includes(ctx.from.id)) return next(); // the admin help
    const active = (await deposits.findOpen(ctx.from.id))?.status === 'active';
    const buy = buyStarsKeyboard(starsPurchaseUrl);
    if (!active) buy.row().text(`Join (deposit ${depositStars} ⭐)`, JOIN_CALLBACK);
    await ctx.reply(introText(depositStars, starsPurchaseUrl), { ...html, reply_markup: buy });
    if (!active) return;
    const lots = await deps.auctions.liveAndUpcoming();
    const lines = lots.map((a) =>
      a.status === 'live' && a.endsAt
        ? `🟢 ${lotTitleHtml(a)}, ends in ${formatRemaining(a.endsAt.getTime() - deps.now().getTime())}`
        : `⏰ ${lotTitleHtml(a)}, coming soon`,
    );
    await ctx.reply([YOU_ARE_IN, '', ...(lines.length ? lines : ['No auctions right now.'])].join('\n'), {
      ...html,
      reply_markup: await notices.backToGroup(),
    });
  });

  pm.command('join', (ctx) => startDeposit(ctx));
  pm.callbackQuery(JOIN_CALLBACK, async (ctx) => {
    await ctx.answerCallbackQuery();
    await startDeposit(ctx);
  });

  pm.command('withdraw', async (ctx) => {
    const r = await payments.withdraw(ctx.from.id);
    if (r.ok) {
      deps.logger.info({ depositId: r.deposit.id, telegramId: ctx.from.id }, 'withdrawal requested');
      return ctx.reply(`Your ${r.deposit.amountStars} ⭐ are on the way back. I’ll message you when it’s done.`);
    }
    switch (r.reason) {
      case 'unsold_lot':
        return ctx.reply(`The sale of “${r.lotTitle}” isn’t completed yet. You can withdraw your deposit once it is.`);
      case 'auction_live':
        return ctx.reply('You can’t withdraw while an auction is live. Try again when it has ended.');
      case 'refund_in_progress':
        return ctx.reply('Your refund is already being processed. If it takes too long, see /paysupport.');
      case 'not_paid':
        return ctx.reply('You haven’t paid the deposit yet, so there’s nothing to withdraw.');
      case 'no_deposit':
        return ctx.reply('You have no deposit to withdraw.');
    }
  });

  pm.command('terms', (ctx) => ctx.reply(termsText(depositStars), html));

  pm.command('paysupport', async (ctx) => {
    const adminId = deps.adminIds[0];
    const [admin] = await deps.users.find({ telegramId: adminId });
    const contact = admin?.username ? `@${escapeHtml(admin.username)}` : `<a href="tg://user?id=${adminId}">the admin</a>`;
    await ctx.reply(paySupportText(depositStars, starsPurchaseUrl, contact), { ...html, reply_markup: buyStarsKeyboard(starsPurchaseUrl) });
  });
}
