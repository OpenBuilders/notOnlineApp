import { Api, InlineKeyboard, InputMediaBuilder } from 'grammy';
import type { Message, PhotoSize } from 'grammy/types';

export interface LotPostImage {
  fileId: string | null;
  sourceUrl?: string | null;
}

export interface LotPost {
  /** The photo shown first (a lot always has at least one). */
  image: LotPostImage;
  /** HTML caption. */
  text: string;
  keyboard?: InlineKeyboard;
}

export interface LotPostResult {
  messageId: number;
  /** Largest size of the posted photo — to cache the file_id of an image sent by URL. */
  photo: { fileId: string; fileUniqueId: string } | undefined;
}

export const largestPhoto = (sizes: PhotoSize[] | undefined) => {
  const p = sizes?.[sizes.length - 1];
  return p ? { fileId: p.file_id, fileUniqueId: p.file_unique_id } : undefined;
};

/** By file_id when known, otherwise by URL (lots inserted straight into the DB). */
export function photoSource(i: LotPostImage): string {
  const s = i.fileId ?? i.sourceUrl;
  if (!s) throw new Error('lot image has neither file_id nor source_url');
  return s;
}

/**
 * A lot is ONE message: a photo with the lot text as its HTML caption and the buttons below
 * (photo carousel ◀ i/n ▶ + Bid). Telegram can't attach buttons to an album, so further
 * photos are shown by swapping the media in place (see showLotPhoto).
 * Used for the wizard preview (admin DM) and for publishing (group).
 */
export async function sendLotPost(api: Api, chatId: number, post: LotPost): Promise<LotPostResult> {
  const m = await api.sendPhoto(chatId, photoSource(post.image), {
    caption: post.text,
    parse_mode: 'HTML',
    reply_markup: post.keyboard,
  });
  return { messageId: m.message_id, photo: largestPhoto(m.photo) };
}

/** Swap the photo of a lot post (carousel), re-sending caption and keyboard with it. */
export async function showLotPhoto(api: Api, chatId: number, messageId: number, post: LotPost): Promise<Message | true> {
  return api.editMessageMedia(
    chatId,
    messageId,
    InputMediaBuilder.photo(photoSource(post.image), { caption: post.text, parse_mode: 'HTML' }),
    { reply_markup: post.keyboard },
  );
}

/** Best-effort removal of messages (e.g. a post of a lot cancelled mid-publish). */
export async function deleteMessagesQuietly(api: Api, chatId: number, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await api.deleteMessages(chatId, ids).catch(() => undefined);
}
