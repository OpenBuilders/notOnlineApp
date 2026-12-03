import { InlineKeyboard } from 'grammy';
import type { NewAuctionInput } from '../../auctions/auctions.service';
import { formatUsd } from '../../common/money';
import {
  parseDurationMinutes,
  parsePriceCents,
  parseProperties,
  parseStepPct,
  parseTitle,
  parseUrl,
  Parsed,
  Property,
} from '../../domain/parsers';
import {
  addBidButton,
  addGalleryRow,
  Gallery,
  LotView,
  nextPriceCents,
  renderControlText,
} from '../../render/control-message';
import type { BotDeps } from '../bot.deps';
import type { WizardContext, WizardConversation } from '../bot.context';
import { sendLotPost, showLotPhoto } from '../lot-post';

export const NEW_AUCTION = 'newAuction';

export const MAX_IMAGES = 5;
export const DEFAULT_STEP_PCT = 5;
export const DEFAULT_DURATION_MIN = 24 * 60;
const STEPS = 7;

/** Callback data used by wizard buttons. Step-specific so a stale button can't affect another step. */
const CB = {
  imagesDone: 'wiz:images:done',
  skip: (step: string) => `wiz:${step}:skip`,
  previewBid: 'wiz:preview:bid',
  previewPic: (i: number) => `wiz:pic:${i}`,
  publish: 'wiz:publish',
  draft: 'wiz:draft',
  cancel: 'wiz:cancel',
};

type WizardImage = NewAuctionInput['images'][number];

/**
 * /new — step-by-step lot creation:
 * images → title → properties → start price → bid step → duration → details link
 * → preview → publish now / save draft / cancel.
 *
 * Runs inside @grammyjs/conversations (replay-based): no side effects outside
 * `ctx.api` calls and `conversation.external()`.
 */
export function newAuctionConversation(deps: BotDeps) {
  return async function newAuction(conversation: WizardConversation, ctx: WizardContext): Promise<void> {
    const header = (n: number, title: string) => `<b>Step ${n}/${STEPS} · ${title}</b>`;
    const html = { parse_mode: 'HTML' as const };

    /** Tell the admin what we expected, whether they sent a message or pressed a stale button. */
    const nudge = async (u: WizardContext, text: string) => {
      if (u.callbackQuery) await u.answerCallbackQuery({ text });
      else await u.reply(text);
    };

    /** Remove the keyboard from a prompt once it has been answered (best effort). */
    const clearKeyboard = async (u: WizardContext) => {
      if (u.callbackQuery?.message) await u.editMessageReplyMarkup().catch(() => undefined);
    };

    /**
     * Ask for a text value until it parses. With `skip`, also offers a button that returns
     * `undefined` (the caller applies the default).
     */
    async function askText<T>(
      step: string,
      prompt: string,
      parse: (s: string) => Parsed<T>,
      skip?: string,
    ): Promise<T | undefined> {
      await ctx.reply(prompt, {
        ...html,
        reply_markup: skip ? new InlineKeyboard().text(skip, CB.skip(step)) : undefined,
      });
      for (;;) {
        const u = await conversation.wait();
        if (skip && u.callbackQuery?.data === CB.skip(step)) {
          await u.answerCallbackQuery();
          await clearKeyboard(u);
          return undefined;
        }
        const text = u.message?.text;
        if (text !== undefined) {
          const r = parse(text);
          if (r.ok) return r.value;
          await u.reply(`⚠️ ${r.error}`);
          continue;
        }
        await nudge(u, skip ? `Please send text, or tap “${skip}”.` : 'Please send text.');
      }
    }

    await ctx.reply(
      '🆕 <b>New lot</b>\nI’ll ask 7 short questions, then show a preview. Send /cancel at any time to stop.',
      html,
    );

    // 1. Images ---------------------------------------------------------------------------
    await ctx.reply(
      `${header(1, 'Photos')}\nSend 1–${MAX_IMAGES} photos (as photos, not files). You can send them as an album.`,
      html,
    );
    const images: WizardImage[] = [];
    let statusId: number | undefined;
    while (images.length < MAX_IMAGES) {
      const u = await conversation.wait();
      const photo = u.message?.photo;
      if (photo?.length) {
        const largest = photo[photo.length - 1];
        images.push({ fileId: largest.file_id, fileUniqueId: largest.file_unique_id });
        // Keep a single status line at the bottom instead of one reply per photo.
        if (statusId) await u.api.deleteMessage(u.chat!.id, statusId).catch(() => undefined);
        statusId = undefined;
        if (images.length < MAX_IMAGES) {
          const m = await u.reply(`🖼 ${images.length}/${MAX_IMAGES} photos. Send more, or tap Done.`, {
            reply_markup: new InlineKeyboard().text('✅ Done', CB.imagesDone),
          });
          statusId = m.message_id;
        }
        continue;
      }
      if (u.callbackQuery?.data === CB.imagesDone && images.length > 0) {
        await u.answerCallbackQuery();
        await clearKeyboard(u);
        break;
      }
      if (u.message?.document?.mime_type?.startsWith('image/')) {
        await u.reply('Please send it as a photo, not as a file (untick “Send as file”).');
        continue;
      }
      await nudge(u, images.length ? 'Send another photo, or tap Done.' : 'Send at least one photo.');
    }
    if (images.length === MAX_IMAGES) {
      if (statusId) await ctx.api.deleteMessage(ctx.chat!.id, statusId).catch(() => undefined);
      await ctx.reply(`🖼 ${MAX_IMAGES}/${MAX_IMAGES} photos — that’s the maximum. Any extra photos are ignored.`);
    }

    // 2. Title ----------------------------------------------------------------------------
    const title = (await askText(
      'title',
      `${header(2, 'Title')}\nSend the lot title. It’s shown in bold at the top of the post.`,
      parseTitle,
    ))!;

    // 3. Properties -----------------------------------------------------------------------
    const properties: Property[] =
      (await askText(
        'props',
        `${header(3, 'Properties')}\nSend up to 4 properties, one per line:\n<code>Year: 1990\nCondition: Mint</code>\nor tap Skip.`,
        parseProperties,
        'Skip',
      )) ?? [];

    // 4. Start price ----------------------------------------------------------------------
    const startPriceCents = (await askText(
      'price',
      `${header(4, 'Starting price')}\nSend the starting price in USD, e.g. <code>100</code> or <code>1250.50</code>.`,
      parsePriceCents,
    ))!;

    // 5. Bid step -------------------------------------------------------------------------
    const bidStepPct =
      (await askText(
        'step',
        `${header(5, 'Bid step')}\nEach bid raises the price by this percentage (rounded up to a tidy amount). ` +
          `Send a number like <code>10</code>, or tap the button for ${DEFAULT_STEP_PCT}%.`,
        parseStepPct,
        `Use ${DEFAULT_STEP_PCT}%`,
      )) ?? DEFAULT_STEP_PCT;

    // 6. Duration -------------------------------------------------------------------------
    const durationMinutes =
      (await askText(
        'duration',
        `${header(6, 'Duration')}\nHow long should the auction run after it’s posted? ` +
          'e.g. <code>24h</code>, <code>90m</code>, <code>2d</code>, <code>1d 12h</code>.',
        parseDurationMinutes,
        'Use 24h',
      )) ?? DEFAULT_DURATION_MIN;

    // 7. Details link ---------------------------------------------------------------------
    const detailsUrl =
      (await askText(
        'link',
        `${header(7, 'Details link')}\nSend a link with more details (shown as “Details”), or tap Skip.`,
        parseUrl,
        'Skip',
      )) ?? null;

    // Preview -----------------------------------------------------------------------------
    const view: LotView = {
      title,
      properties,
      detailsUrl,
      startPriceCents,
      currentPriceCents: startPriceCents,
      bidStepPct,
      bidCount: 0,
      leader: null,
      endsAt: null,
      durationMinutes,
    };
    await ctx.reply('👀 <b>Preview</b> — this is how the lot will look in the group:', html);
    const previewText = renderControlText(view, new Date(await conversation.now()));
    const previewPost = (g: Gallery) => ({
      image: images[g.index],
      text: previewText,
      keyboard: addBidButton(addGalleryRow(new InlineKeyboard(), g, CB.previewPic), view, CB.previewBid),
    });
    let shown = 0;
    const preview = await sendLotPost(ctx.api, ctx.chat!.id, previewPost({ index: 0, count: images.length }));
    await ctx.reply(
      `First bid: <b>${formatUsd(nextPriceCents(view))}</b>. Publish it now, or save it as a draft for later?`,
      {
        ...html,
        reply_markup: new InlineKeyboard()
          .text('🚀 Publish now', CB.publish)
          .text('💾 Save draft', CB.draft)
          .row()
          .text('✖️ Cancel', CB.cancel),
      },
    );

    for (;;) {
      const u = await conversation.wait();
      const data = u.callbackQuery?.data;
      const pic = /^wiz:pic:(\d+)$/.exec(data ?? '');
      if (pic) {
        await u.answerCallbackQuery();
        const index = Number(pic[1]);
        if (index !== shown && index < images.length) {
          shown = index;
          await showLotPhoto(ctx.api, ctx.chat!.id, preview.messageId, previewPost({ index, count: images.length }));
        }
        continue;
      }
      if (data === CB.previewBid) {
        await u.answerCallbackQuery({ text: 'This is a preview. Bidding opens once the lot is published.' });
        continue;
      }
      if (data === CB.cancel) {
        await u.answerCallbackQuery();
        await clearKeyboard(u);
        await u.reply('Cancelled. Nothing was saved.');
        return;
      }
      if (data === CB.publish || data === CB.draft) {
        const mode = data === CB.publish ? 'publish' : 'draft';
        await u.answerCallbackQuery();
        await clearKeyboard(u);
        const from = u.from!;
        const id = await conversation.external(async () => {
          const creator = await deps.users.upsertFromTelegram(from, { hasStartedBot: true });
          const input: NewAuctionInput = {
            title, images, stickerFileId: null, properties, startPriceCents, bidStepPct, durationMinutes, detailsUrl,
            createdByUserId: creator.id,
          };
          const lot = await deps.auctions.create(input, mode);
          deps.logger.info({ auctionId: lot.id, mode, adminId: from.id }, 'auction created via wizard');
          return lot.id;
        });
        await u.reply(
          mode === 'publish'
            ? `✅ Lot #${id} is scheduled and will be posted to the group shortly.`
            : `💾 Lot #${id} saved as a draft. Publish it later with /publish ${id}.`,
        );
        return;
      }
      await nudge(u, 'Choose Publish now, Save draft or Cancel.');
    }
  };
}
