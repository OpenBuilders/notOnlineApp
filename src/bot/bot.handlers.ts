import { conversations, createConversation } from '@grammyjs/conversations';
import { Bot, Context, InlineKeyboard } from 'grammy';
import { toLotView } from '../auctions/auctions.service';
import { escapeHtml } from '../common/html';
import { formatUsd } from '../common/money';
import { formatRemaining } from '../domain/format';
import { parseLotId } from '../domain/parsers';
import { nextBidCents } from '../domain/pricing';
import { AuctionStatus } from '../generated/prisma/client';
import { messageLink } from '../common/message-link';
import { fromDbId } from '../common/telegram-id';
import { EDIT_PRIORITY } from '../live/edit-queue';
import { BID_CALLBACK_RE, GALLERY_CALLBACK_RE, bidCallbackData, leaderName } from '../render/control-message';
import type { BotContext } from './bot.context';
import type { BotDeps } from './bot.deps';
import { NEW_AUCTION, newAuctionConversation } from './wizard/new-auction.conversation';

const ADMIN_COMMANDS = ['new', 'list', 'cancel', 'publish'];

const STATUS_ICON: Record<AuctionStatus, string> = {
  draft: '📝', scheduled: '⏰', live: '🟢', closed: '🏁', cancelled: '✖️',
};

const ADMIN_HELP = [
  '<b>Admin commands</b>',
  '/new — create a lot (step-by-step)',
  '/list — recent lots',
  '/publish &lt;id&gt; — publish a draft',
  '/cancel &lt;id&gt; — cancel a lot',
  '/cancel — stop the /new wizard',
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

  registerBidHandler(bot, deps);
  registerGalleryHandler(bot, deps);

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

  pm.command('start', async (ctx) => {
    if (isAdmin(ctx)) return ctx.reply(`👋 Hi, admin!\n\n${ADMIN_HELP}`, html);
    return ctx.reply(
      '👋 Hi! Auctions run in the group — tap the Bid button under a lot to bid.\n' +
        'I’ll message you here if someone outbids you or if you win.',
    );
  });

  // Admin commands are private-only; non-admins get a short refusal.
  pm.filter((ctx) => !isAdmin(ctx)).command(ADMIN_COMMANDS, (ctx) => ctx.reply('This command is only for auction admins.'));

  const admin = pm.filter(isAdmin);

  admin.command('help', (ctx) => ctx.reply(ADMIN_HELP, html));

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
    if (lot.status === 'closed' || lot.status === 'cancelled') return ctx.reply(`Lot #${lot.id} is already ${lot.status}.`);
    const bids = lot.bidCount ? ` with ${lot.bidCount} ${lot.bidCount === 1 ? 'bid' : 'bids'}` : '';
    return ctx.reply(`Cancel lot #${lot.id} “${escapeHtml(lot.title)}” (${lot.status}${bids})?`, {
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

  admin.command('list', async (ctx) => {
    const lots = await deps.auctions.list(20);
    if (!lots.length) return ctx.reply('No lots yet. Create one with /new.');
    const now = Date.now();
    const lines = lots.map((a) => {
      const v = toLotView(a);
      const price = v.bidCount ? formatUsd(v.currentPriceCents) : `from ${formatUsd(v.startPriceCents)}`;
      const extra =
        a.status === 'live' && a.endsAt ? ` · ends in ${formatRemaining(a.endsAt.getTime() - now)}`
        : a.status === 'closed' && v.leader ? ` · won by ${escapeHtml(leaderName(v.leader))}`
        : '';
      return `${STATUS_ICON[a.status]} <b>#${a.id}</b> ${escapeHtml(a.title)} — ${price}${extra}`;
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

const MEMBER_STATUSES = new Set(['member', 'administrator', 'creator']);

/** The Bid button under a lot in the group: `bid:<auctionId>:<expectedCents>`. */
/** Picture attached to the group's new-bid (outbid) notice. */
const NEW_BID_IMAGE_URL = 'https://not.ams3.cdn.digitaloceanspaces.com/auction/new_bid.jpeg';

function registerBidHandler(bot: Bot<BotContext>, deps: BotDeps) {
  bot.callbackQuery(BID_CALLBACK_RE, async (ctx) => {
    const auctionId = Number(ctx.match[1]);
    const expectedCents = Number(ctx.match[2]);
    const alert = (text: string) => ctx.answerCallbackQuery({ text, show_alert: true });

    try {
      let memberStatus: string;
      try {
        memberStatus = (await ctx.api.getChatMember(deps.groupChatId, ctx.from.id)).status;
      } catch (err) {
        deps.logger.warn({ auctionId, telegramId: ctx.from.id, err }, 'membership check failed');
        return await alert('I couldn’t check your group membership. Please try again.');
      }
      if (!MEMBER_STATUSES.has(memberStatus)) {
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
            return await alert(r.status === 'cancelled' ? 'This auction was cancelled.' : r.status === 'closed' ? 'This auction has ended.' : 'This auction isn’t open for bids.');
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
          .sendPhoto(chatId, NEW_BID_IMAGE_URL, {
            caption: [
              `<b>${formatUsd(r.amountCents)}</b>`,
              '',
              `New bid from ${escapeHtml(leaderName(r.bidder))} on ${escapeHtml(r.auction.title)}`,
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
          `You were outbid on “${escapeHtml(r.auction.title)}”, now <b>${formatUsd(r.amountCents)}</b>.`,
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
 * Photo carousel under a lot in the group: `pic:<auctionId>:<index>`. The wanted photo is stored
 * on the lot and the swap goes through the edit queue, so carousel taps share the group's edit
 * budget with bids and the countdown instead of exhausting it.
 */
function registerGalleryHandler(bot: Bot<BotContext>, deps: BotDeps) {
  bot.callbackQuery(GALLERY_CALLBACK_RE, async (ctx) => {
    const auctionId = Number(ctx.match[1]);
    const index = Number(ctx.match[2]);
    try {
      const a = await deps.auctions.findById(auctionId);
      const msg = ctx.callbackQuery.message;
      if (!a || a.chatId === null || !msg || a.controlMessageId !== msg.message_id || index >= a.images.length) {
        return await ctx.answerCallbackQuery({ text: 'This button is no longer active.' });
      }
      await ctx.answerCallbackQuery();
      if (await deps.auctions.showImage(auctionId, index)) {
        deps.editQueue.enqueue(fromDbId(a.chatId), auctionId, EDIT_PRIORITY.bid);
      }
    } catch (err) {
      deps.logger.error({ auctionId, index, err }, 'photo carousel failed');
      await ctx.answerCallbackQuery().catch(() => undefined);
    }
  });
}
