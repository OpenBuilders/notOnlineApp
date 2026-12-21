import { InlineKeyboard } from 'grammy';
import type { NewAuctionInput } from '../../auctions/auctions.service';
import { formatUsd } from '../../common/money';
import { AuctionImageUploadError } from '../../storage/auction-image-storage';
import type { MessageEntity } from 'grammy/types';
import {
  parseDurationMinutes,
  parseLotText,
  parsePriceCents,
  parseStepPct,
  Parsed,
} from '../../domain/parsers';
import { LotView, nextPriceCents, renderBidKeyboard, renderControlText } from '../../render/control-message';
import type { BotDeps } from '../bot.deps';
import type { WizardContext, WizardConversation } from '../bot.context';
import { sendLotPost } from '../lot-post';

export const NEW_AUCTION = 'newAuction';

export const MAX_MEDIA = 5;
/** @deprecated Use MAX_MEDIA: a lot can now also contain MP4 videos. */
export const MAX_IMAGES = MAX_MEDIA;
export const DEFAULT_STEP_PCT = 5;
export const DEFAULT_DURATION_MIN = 24 * 60;
const STEPS = 5;

/** Callback data used by wizard buttons. Step-specific so a stale button can't affect another step. */
const CB = {
  imagesDone: 'wiz:images:done',
  skip: (step: string) => `wiz:${step}:skip`,
  previewBid: 'wiz:preview:bid',
  publish: 'wiz:publish',
  draft: 'wiz:draft',
  cancel: 'wiz:cancel',
};

type WizardMedia = NewAuctionInput['images'][number];

/**
 * /new — step-by-step lot creation:
 * photos/videos → lot text → start price → bid step → duration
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
     * Ask for a text value until it parses (the parser also gets the message's formatting).
     * With `skip`, also offers a button that returns `undefined` (the caller applies the default).
     */
    async function askText<T>(
      step: string,
      prompt: string,
      parse: (s: string, entities: MessageEntity[]) => Parsed<T>,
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
          const r = parse(text, u.message?.entities ?? []);
          if (r.ok) return r.value;
          await u.reply(`⚠️ ${r.error}`);
          continue;
        }
        await nudge(u, skip ? `Please send text, or tap “${skip}”.` : 'Please send text.');
      }
    }

    await ctx.reply(
      `🆕 <b>New lot</b>\nI’ll ask ${STEPS} short questions, then show a preview. Send /cancel at any time to stop.`,
      html,
    );

    // 1. Media ----------------------------------------------------------------------------
    await ctx.reply(
      `${header(1, 'Media')}\nSend 1–${MAX_MEDIA} photos or MP4 videos (not as files); you can mix them in an album. ` +
        'Or send one GIF/animation by itself.',
      html,
    );
    const images: WizardMedia[] = [];
    let statusId: number | undefined;
    while (images.length < MAX_MEDIA) {
      const u = await conversation.wait();
      // Telegram identifies actual GIF/silent-MP4 animations separately from videos and documents.
      // It may also populate `document` for backwards compatibility, so inspect this first.
      const animation = u.message?.animation;
      if (animation) {
        if (images.length) {
          await u.reply('An animation must be the only media item in a lot. Send /new to start again with the animation.');
          continue;
        }
        if (animation.mime_type && !['image/gif', 'video/mp4'].includes(animation.mime_type)) {
          await u.reply('Please send a GIF or MP4 animation. Other animation formats are not supported.');
          continue;
        }
        images.push({ fileId: animation.file_id, fileUniqueId: animation.file_unique_id, mediaType: 'animation' });
        if (statusId) await u.api.deleteMessage(u.chat!.id, statusId).catch(() => undefined);
        break;
      }
      const photo = u.message?.photo;
      if (photo?.length) {
        const largest = photo[photo.length - 1];
        images.push({ fileId: largest.file_id, fileUniqueId: largest.file_unique_id, mediaType: 'photo' });
        // Keep a single status line at the bottom instead of one reply per photo.
        if (statusId) await u.api.deleteMessage(u.chat!.id, statusId).catch(() => undefined);
        statusId = undefined;
        if (images.length < MAX_MEDIA) {
          const m = await u.reply(`📎 ${images.length}/${MAX_MEDIA} media items. Send more, or tap Done.`, {
            reply_markup: new InlineKeyboard().text('✅ Done', CB.imagesDone),
          });
          statusId = m.message_id;
        }
        continue;
      }
      const video = u.message?.video;
      if (video) {
        if (video.mime_type && video.mime_type !== 'video/mp4') {
          await u.reply('Please send an MP4 video. Other video formats are not supported by Telegram video posts.');
          continue;
        }
        images.push({ fileId: video.file_id, fileUniqueId: video.file_unique_id, mediaType: 'video' });
        if (statusId) await u.api.deleteMessage(u.chat!.id, statusId).catch(() => undefined);
        statusId = undefined;
        if (images.length < MAX_MEDIA) {
          const m = await u.reply(`📎 ${images.length}/${MAX_MEDIA} media items. Send more, or tap Done.`, {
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
      if (u.message?.document?.mime_type?.match(/^(image|video)\//)) {
        await u.reply('Please send it as a photo, MP4 video or GIF/animation, not as a file (untick “Send as file”).');
        continue;
      }
      await nudge(
        u,
        images.length
          ? 'Send another photo or MP4 video, or tap Done. An animation must be sent by itself.'
          : 'Send at least one photo, MP4 video or GIF/animation.',
      );
    }
    if (images.length === MAX_MEDIA) {
      if (statusId) await ctx.api.deleteMessage(ctx.chat!.id, statusId).catch(() => undefined);
      await ctx.reply(`📎 ${MAX_MEDIA}/${MAX_MEDIA} media items — that’s the maximum. Any extra media is ignored.`);
    }

    // 2. Lot text ------------------------------------------------------------------------
    const lotText = (await askText(
      'text',
      `${header(2, 'Lot text')}\nSend the title and description in one message. Formatting is kept as is: ` +
        'bold, italic, links, quotes, custom emoji… The first line is used as the lot’s name in lists.',
      parseLotText,
    ))!;
    const { title, html: descriptionHtml } = lotText;

    // 3. Start price ----------------------------------------------------------------------
    const startPriceCents = (await askText(
      'price',
      `${header(3, 'Starting price')}\nSend the starting price in USD, e.g. <code>100</code> or <code>1250.50</code>.`,
      parsePriceCents,
    ))!;

    // 4. Bid step -------------------------------------------------------------------------
    const bidStepPct =
      (await askText(
        'step',
        `${header(4, 'Bid step')}\nEach bid raises the price by this percentage (rounded up to a tidy amount). ` +
          `Send a number like <code>10</code>, or tap the button for ${DEFAULT_STEP_PCT}%.`,
        parseStepPct,
        `Use ${DEFAULT_STEP_PCT}%`,
      )) ?? DEFAULT_STEP_PCT;

    // 5. Duration -------------------------------------------------------------------------
    const durationMinutes =
      (await askText(
        'duration',
        `${header(5, 'Duration')}\nHow long should the auction run after it’s posted? ` +
          'e.g. <code>24h</code>, <code>90m</code>, <code>2d</code>, <code>1d 12h</code>.',
        parseDurationMinutes,
        'Use 24h',
      )) ?? DEFAULT_DURATION_MIN;

    // Preview -----------------------------------------------------------------------------
    const view: LotView = {
      title,
      descriptionHtml,
      startPriceCents,
      currentPriceCents: startPriceCents,
      bidStepPct,
      bidCount: 0,
      leader: null,
      endsAt: null,
      durationMinutes,
    };
    await ctx.reply('👀 <b>Preview</b> — this is how the lot will look in the group:', html);
    await sendLotPost(ctx.api, ctx.chat!.id, {
      images,
      text: renderControlText(view, new Date(await conversation.now())),
      keyboard: renderBidKeyboard(view, CB.previewBid),
    });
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
        let id: number;
        try {
          id = await conversation.external(async () => {
            const creator = await deps.users.upsertFromTelegram(from, { hasStartedBot: true });
            const input: NewAuctionInput = {
              title, descriptionHtml, images, startPriceCents, bidStepPct, durationMinutes,
              createdByUserId: creator.id,
            };
            const lot = await deps.auctions.create(input, mode);
            deps.logger.info({ auctionId: lot.id, mode, adminId: from.id }, 'auction created via wizard');
            return lot.id;
          });
        } catch (error) {
          deps.logger.error({ err: error, adminId: from.id }, 'auction media upload failed');
          await u.reply(
            error instanceof AuctionImageUploadError
              ? '⚠️ Couldn’t upload the media to storage. The lot was not saved. Please try again.'
              : '⚠️ Couldn’t save the lot. Please try again.',
          );
          return;
        }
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
