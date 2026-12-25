import { conversations, createConversation } from '@grammyjs/conversations';
import { Bot, Context, InlineKeyboard } from 'grammy';
import { toLotView } from '../auctions/auctions.service';
import { randomBidGif } from '../common/gifs';
import { escapeHtml } from '../common/html';
import { formatUsd } from '../common/money';
import { formatRemaining } from '../domain/format';
import { parseLotId } from '../domain/parsers';
import { nextBidCents } from '../domain/pricing';
import { AuctionStatus } from '../generated/prisma/client';
import { messageLink } from '../common/message-link';
import { fromDbId } from '../common/telegram-id';
import { EDIT_PRIORITY } from '../live/edit-queue';
import { BID_CALLBACK_RE, bidCallbackData, leaderName } from '../render/control-message';
import type { BotContext } from './bot.context';
import type { BotDeps } from './bot.deps';
import { DEPOSIT_ADMIN_COMMANDS, registerDepositAdminHandlers } from './deposit-admin.handlers';
import { registerDepositHandlers, registerPreCheckout } from './deposit.handlers';
import { isGroupMember } from './membership';
import { NEW_AUCTION, newAuctionConversation } from './wizard/new-auction.conversation';
import { lotTitleHtml } from '../common/entities-html';

const ADMIN_COMMANDS = ['new', 'list', 'cancel', 'publish', 'sold', ...DEPOSIT_ADMIN_COMMANDS];

const STATUS_ICON: Record<AuctionStatus, string> = {
  draft: '📝', scheduled: '⏰', live: '🟢', closed: '🏁', cancelled: '✖️', sold: '✅',
};

const ADMIN_HELP = [
  '<b>Admin commands</b>',
  '/new — create a lot (step-by-step)',
  '/list — recent lots',
  '/publish &lt;id&gt; — publish a draft',
  '/cancel &lt;id&gt; — cancel a lot',
  '/cancel — stop the /new wizard',
  '/sold &lt;lot id&gt; — the sale is completed; deposits can be withdrawn',
  '/deposits — totals, or /deposits &lt;user&gt; for one user',
  '/refund &lt;deposit id&gt; — refund an unmatched payment',
  '/refund_retry &lt;deposit id&gt; — retry a failed refund',
  '/forfeit &lt;deposit id&gt; — the winner never completed the purchase',
].join('\n');

export function registerHandlers(bot: Bot<BotContext>, deps: BotDeps): void {
  const isAdmin = (ctx: Context) => !!ctx.from && deps.adminIds.includes(ctx.from.id);
  const html = { parse_mode: 'HTML' as const };

  bot.catch((err) => {
    deps.logger.error({ err: err.error, updateId: err.ctx.update.update_id }, 'bot handler failed');
  });

  // Must come first: composers below (bot.chatType, .filter) are installed at the point they're
  // created, and they need ctx.conversation.
  bot.use(conversations());

  // Outside private chats (handled below): keep names current, but never let that block the update.
  bot.on(['message', 'callback_query', 'pre_checkout_query'], async (ctx, next) => {
    // 777000 is Telegram itself (automatically forwarded channel posts).
    if (ctx.from && ctx.chat?.type !== 'private' && !ctx.from.is_bot && ctx.from.id !== 777000) {
      await deps.users
        .upsertFromTelegram(ctx.from)
        .catch((err) => deps.logger.warn({ telegramId: ctx.from?.id, err }, 'could not update the user'));
    }
    await next();
  });

  registerPreCheckout(bot, deps);
  registerBidHandler(bot, deps);
  registerRetiredButtons(bot);
  registerJoinLeaveCleanup(bot, deps);
  registerMentionReply(bot, deps);

  const pm = bot.chatType('private');

  // User blocked / unblocked the bot → controls whether we may DM them (outbid / winner notices).
  pm.on('my_chat_member', async (ctx) => {
    const status = ctx.myChatMember.new_chat_member.status;
    await deps.users.setHasStartedBot(ctx.from.id, status !== 'kicked' && status !== 'left');
  });

  // Keep the users table fresh. Any private message means the user has a chat with the bot.
  pm.on(['message', 'callback_query'], async (ctx, next) => {
    if (!ctx.from.is_bot) await deps.users.upsertFromTelegram(ctx.from, { hasStartedBot: true });
    await next();
  });

  registerDepositHandlers(pm, deps);
  // Only admins get here: everyone else is answered by the deposit handlers.
  pm.command('start', (ctx) => ctx.reply(`👋 Hi, admin!\n\n${ADMIN_HELP}`, html));

  // Admin commands are private-only; non-admins get a short refusal.
  pm.filter((ctx) => !isAdmin(ctx)).command(ADMIN_COMMANDS, (ctx) => ctx.reply('This command is only for auction admins.'));

  const admin = pm.filter(isAdmin);

  admin.command('help', (ctx) => ctx.reply(ADMIN_HELP, html));
  registerDepositAdminHandlers(admin, deps);

  // Handled BEFORE the conversation middleware, so they also work while the wizard is open.
  admin.command('cancel', async (ctx) => {
    const arg = ctx.match.trim();
    if (!arg) {
      if (ctx.conversation.active(NEW_AUCTION)) {
        await ctx.conversation.exit(NEW_AUCTION);
        return ctx.reply('Wizard stopped. Nothing was saved.');
      }
      return ctx.reply('Usage: /cancel <lot id>. To stop the /new wizard, send /cancel while it’s open.');
    }
    const id = parseLotId(arg);
    if (!id.ok) return ctx.reply(id.error);
    const lot = await deps.auctions.findById(id.value);
    if (!lot) return ctx.reply(`Lot #${id.value} not found.`);
    if (lot.status === 'closed' || lot.status === 'cancelled' || lot.status === 'sold') return ctx.reply(`Lot #${lot.id} is already ${lot.status}.`);
    const bids = lot.bidCount ? ` with ${lot.bidCount} ${lot.bidCount === 1 ? 'bid' : 'bids'}` : '';
    return ctx.reply(`Cancel lot #${lot.id} “${lotTitleHtml(lot)}” (${lot.status}${bids})?`, {
      ...html,
      reply_markup: new InlineKeyboard().text('Yes, cancel it', `adm:cancel:${lot.id}`).text('No', 'adm:keep'),
    });
  });

  admin.callbackQuery(/^adm:cancel:(\d+)$/, async (ctx) => {
    const r = await deps.auctions.cancel(Number(ctx.match[1]));
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup().catch(() => undefined);
    if (!r.ok) {
      return ctx.reply(r.reason === 'not_found' ? 'Lot not found.' : `Can’t cancel: the lot is already ${r.status}.`);
    }
    deps.logger.info({ auctionId: r.auction.id, previousStatus: r.previousStatus, adminId: ctx.from.id }, 'auction cancelled');
    if (r.previousStatus === AuctionStatus.live) {
      // Mark the group post as cancelled and remove the Bid button.
      const fresh = await deps.auctions.findById(r.auction.id);
      try {
        if (fresh) await deps.controlMessages.refresh(fresh);
      } catch (err) {
        deps.logger.error({ auctionId: r.auction.id, err }, 'failed to update control message after cancel');
        return ctx.reply(`✖️ Lot #${r.auction.id} cancelled, but I couldn’t update the group post.`);
      }
      return ctx.reply(`✖️ Lot #${r.auction.id} cancelled. The group post now shows it as cancelled.`);
    }
    return ctx.reply(`✖️ Lot #${r.auction.id} cancelled.`);
  });

  admin.callbackQuery('adm:keep', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Kept.' });
    await ctx.editMessageReplyMarkup().catch(() => undefined);
  });

  admin.command('publish', async (ctx) => {
    const id = parseLotId(ctx.match);
    if (!id.ok) return ctx.reply('Usage: /publish <lot id> — publishes a draft.');
    if (await deps.auctions.publishDraft(id.value)) {
      deps.logger.info({ auctionId: id.value, adminId: ctx.from.id }, 'draft published');
      return ctx.reply(`✅ Lot #${id.value} is scheduled and will be posted to the group shortly.`);
    }
    const lot = await deps.auctions.findById(id.value);
    return ctx.reply(lot ? `Lot #${lot.id} is ${lot.status}, not a draft.` : `Lot #${id.value} not found.`);
  });

  admin.command('sold', async (ctx) => {
    const id = parseLotId(ctx.match);
    if (!id.ok) return ctx.reply('Usage: /sold <lot id> — the sale is completed; deposits can be withdrawn.');
    const lot = await deps.auctions.markSold(id.value, deps.now());
    if (!lot) {
      const a = await deps.auctions.findById(id.value);
      return ctx.reply(
        !a ? `Lot #${id.value} not found.`
        : a.status === AuctionStatus.sold ? `Lot #${a.id} is already sold.`
        : a.status !== AuctionStatus.closed ? `Lot #${a.id} is ${a.status}. Only a closed lot can be marked as sold.`
        : `Lot #${a.id} has no winner.`,
      );
    }
    deps.logger.info({ auctionId: lot.id, adminId: ctx.from.id }, 'lot marked as sold');
    if (lot.winnerDeposit?.status === 'active' && lot.leader) {
      await deps.notifier.dmOne(
        fromDbId(lot.leader.telegramId),
        `The sale of “${lotTitleHtml(lot)}” is completed. If you want your ${lot.winnerDeposit.amountStars} ⭐ deposit back, send /withdraw when no other auction is running.`,
      );
    }
    return ctx.reply(`✅ Lot #${lot.id} is sold. It no longer blocks withdrawals.`);
  });

  admin.command('list', async (ctx) => {
    const lots = await deps.auctions.list(20);
    if (!lots.length) return ctx.reply('No lots yet. Create one with /new.');
    const now = Date.now();
    const lines = lots.map((a) => {
      const v = toLotView(a);
      const price = v.bidCount ? formatUsd(v.currentPriceCents) : `from ${formatUsd(v.startPriceCents)}`;
      const extra =
        a.status === 'live' && a.endsAt ? ` · ends in ${formatRemaining(a.endsAt.getTime() - now)}`
        : (a.status === 'closed' || a.status === 'sold') && v.leader ? ` · won by ${escapeHtml(leaderName(v.leader))}${a.status === 'closed' && a.winnerDepositId ? ' · not sold yet' : ''}`
        : '';
      return `${STATUS_ICON[a.status]} <b>#${a.id}</b> ${lotTitleHtml(a)} — ${price}${extra}`;
    });
    return ctx.reply(`<b>Recent lots</b>\n${lines.join('\n')}`, html);
  });

  // /new while the wizard is open restarts it: exit first, then let the update fall through.
  admin.command('new', async (ctx, next) => {
    await ctx.conversation.exitAll();
    await next();
  });

  admin.use(createConversation(newAuctionConversation(deps), NEW_AUCTION));

  admin.command('new', (ctx) => ctx.conversation.enter(NEW_AUCTION));

  // Every callback query gets an answer, even for stale buttons (e.g. a wizard that was closed).
  bot.on('callback_query', (ctx) => ctx.answerCallbackQuery({ text: 'This button is no longer active.' }));

  pm.on('message', (ctx) =>
    isAdmin(ctx)
      ? ctx.reply('Send /new to create a lot, or /help for all commands.')
      : ctx.reply('Auctions run in the group — tap the Bid button under a lot to bid.'),
  );
}

/** Callback answers are limited to 200 characters. */
const clip = (title: string) => (title.length > 80 ? `${title.slice(0, 79)}…` : title);

/** The Bid button under a lot in the group: `bid:<auctionId>:<expectedCents>`. */
function registerBidHandler(bot: Bot<BotContext>, deps: BotDeps) {
  bot.callbackQuery(BID_CALLBACK_RE, async (ctx) => {
    const auctionId = Number(ctx.match[1]);
    const expectedCents = Number(ctx.match[2]);
    const alert = (text: string) => ctx.answerCallbackQuery({ text, show_alert: true });

    try {
      let member: boolean;
      try {
        member = await isGroupMember(ctx.api, deps.groupChatId, ctx.from.id);
      } catch (err) {
        deps.logger.warn({ auctionId, telegramId: ctx.from.id, err }, 'membership check failed');
        return await alert('I couldn’t check your group membership. Please try again.');
      }
      if (!member) {
        return await alert('Only members of the auction group can bid. Join the group first.');
      }

      const r = await deps.bids.placeBid(auctionId, expectedCents, ctx.from);
      if (!r.ok) {
        const chatId = ctx.callbackQuery.message?.chat.id;
        switch (r.reason) {
          case 'price_moved':
            // The button they pressed is stale — make sure the post catches up.
            if (chatId) deps.editQueue.enqueue(chatId, auctionId, EDIT_PRIORITY.bid);
            return await alert(`Price moved to ${formatUsd(r.currentCents!)}, try again.`);
          case 'already_leader':
            return await alert(`You’re already the leader at ${formatUsd(r.currentCents!)}.`);
          case 'ended':
            return await alert('This auction has ended.');
          case 'not_live':
            return await alert(r.status === 'cancelled' ? 'This auction was cancelled.' : r.status === 'closed' || r.status === 'sold' ? 'This auction has ended.' : 'This auction isn’t open for bids.');
          case 'no_deposit':
            // Opens the bot chat at the deposit.
            return await ctx.answerCallbackQuery({ url: deps.joinUrl() });
          case 'backing_other':
            return await alert(`Your deposit is already backing your lead on ${clip(r.backingTitle!)}. Win or get outbid first.`);
          case 'not_found':
            return await alert('This lot no longer exists.');
        }
      }

      deps.logger.info(
        { auctionId, userId: r.bidder.id, telegramId: ctx.from.id, amountCents: r.amountCents, extended: r.extended },
        'bid accepted',
      );
      await ctx.answerCallbackQuery({
        text: `✅ Your bid of ${formatUsd(r.amountCents)} is in — you’re the leader!` +
          (r.extended ? ' The auction was extended by 2 minutes.' : ''),
      });
      const chatId = fromDbId(r.auction.chatId!);
      deps.editQueue.enqueue(chatId, auctionId, EDIT_PRIORITY.bid);

      const prev = r.previousLeader;
      if (prev && prev.id !== r.bidder.id) {
        // Public "new bid" notice in the group, threaded under the lot post, with a button to outbid. Best-effort.
        const nextCents = nextBidCents(r.amountCents, r.auction.bidStepPct.toNumber());
        await ctx.api
          .sendAnimation(chatId, randomBidGif(), {
            caption: [
              `<b>${formatUsd(r.amountCents)}</b>`,
              '',
              `New bid from ${escapeHtml(leaderName(r.bidder))} on ${lotTitleHtml(r.auction)}`,
              '',
              `${escapeHtml(leaderName(prev))}, you’ve been outbid`,
            ].join('\n'),
            parse_mode: 'HTML',
            reply_markup: new InlineKeyboard().text(
              `Bid ${formatUsd(nextCents)}`,
              bidCallbackData(auctionId, nextCents),
            ),
            disable_notification: true,
            ...(r.auction.controlMessageId
              ? { reply_parameters: { message_id: r.auction.controlMessageId, allow_sending_without_reply: true } }
              : {}),
          })
          .catch((err) => deps.logger.warn({ auctionId, err }, 'group outbid notice failed'));
      }
      if (prev && prev.id !== r.bidder.id && prev.hasStartedBot) {
        const link = r.auction.controlMessageId ? messageLink(chatId, r.auction.controlMessageId) : null;
        await deps.notifier.dmOne(
          fromDbId(prev.telegramId),
          `You were outbid on “${lotTitleHtml(r.auction)}”, now <b>${formatUsd(r.amountCents)}</b>.`,
          link ? { keyboard: new InlineKeyboard().url('Go to group', link) } : {},
        );
      }
    } catch (err) {
      deps.logger.error({ auctionId, telegramId: ctx.from.id, err }, 'bid handling failed');
      await alert('Something went wrong, your bid was not placed. Please try again.').catch(() => undefined);
    }
  });
}

/**
 * "X joined the group" / "X left the group" service messages in the auction group are deleted, so
 * the group shows only lots and bids. Needs the bot to be an admin with "Delete messages"; if it
 * isn't, that's logged once and the messages stay.
 */
function registerJoinLeaveCleanup(bot: Bot<BotContext>, deps: BotDeps) {
  let warned = false;
  bot
    .filter((ctx) => ctx.chat?.id === deps.groupChatId)
    .on(['message:new_chat_members', 'message:left_chat_member'], async (ctx) => {
      try {
        await ctx.deleteMessage();
      } catch (err) {
        if (!warned) {
          warned = true;
          deps.logger.warn({ chatId: ctx.chat.id, err }, 'could not delete join/leave message (is the bot an admin with “Delete messages”?)');
        }
      }
    });
}

/** Replies to a mention of the bot in a group while nothing is live. */
export const NOTHING_LIVE_REPLIES = ['not yet', 'nothing live', 'silence...', 'wait for something', 'nothing ready'];

/** Whether a message @mentions this bot (by username, or a text mention of its user). */
function mentionsBot(ctx: Context): boolean {
  const m = ctx.msg;
  if (!m) return false;
  const text = m.text ?? m.caption ?? '';
  const me = `@${ctx.me.username}`.toLowerCase();
  return (m.entities ?? m.caption_entities ?? []).some((e) =>
    e.type === 'mention' ? text.slice(e.offset, e.offset + e.length).toLowerCase() === me
    : e.type === 'text_mention' ? e.user.id === ctx.me.id
    : false,
  );
}

/**
 * Someone @mentions the bot in a group while no auction is live → a short random reply.
 * While something is live the mention is ignored. The bot sees plain group messages only as an
 * admin (or with privacy mode off).
 */
function registerMentionReply(bot: Bot<BotContext>, deps: BotDeps, random = Math.random) {
  bot
    .chatType(['group', 'supergroup'])
    .on(['message:text', 'message:caption'])
    .filter(mentionsBot, async (ctx) => {
      try {
        if (await deps.auctions.hasLive()) return;
        const text = NOTHING_LIVE_REPLIES[Math.floor(random() * NOTHING_LIVE_REPLIES.length)];
        await ctx.reply(text, { reply_parameters: { message_id: ctx.msg.message_id, allow_sending_without_reply: true } });
      } catch (err) {
        deps.logger.warn({ chatId: ctx.chat.id, err }, 'mention reply failed');
      }
    });
}

/** ◀ / ▶ photo buttons on lot posts from before the album layout: answer, so the tap doesn't hang. */
function registerRetiredButtons(bot: Bot<BotContext>) {
  bot.callbackQuery(/^pic:/, (ctx) => ctx.answerCallbackQuery({ text: 'This button is no longer active.' }));
}
