import { Api, InlineKeyboard, InputMediaBuilder } from 'grammy';
import type { PhotoSize } from 'grammy/types';

export interface LotPostImage {
  fileId?: string | null;
  sourceUrl?: string | null;
}

export interface LotPost {
  /** All photos of the lot, in order (a lot always has at least one). */
  images: LotPostImage[];
  /** HTML text of the lot message. */
  text: string;
  keyboard?: InlineKeyboard;
}

export interface LotPostResult {
  /** The text message with the lot info and buttons — the one that gets edited. */
  messageId: number;
  /** The photo message(s) above it. */
  photoMessageIds: number[];
  /** Largest size of each posted photo, in order — to cache the file_id of images sent by URL. */
  photos: ({ fileId: string; fileUniqueId: string } | undefined)[];
}

export const largestPhoto = (sizes: PhotoSize[] | undefined) => {
  const photo = sizes?.[sizes.length - 1];
  return photo ? { fileId: photo.file_id, fileUniqueId: photo.file_unique_id } : undefined;
};

/** Telegram posts retain the original photo; public URLs are for the API and website. */
export function photoSource(i: LotPostImage): string {
  const s = i.fileId ?? i.sourceUrl;
  if (!s) throw new Error('lot image has neither file_id nor source_url');
  return s;
}

/**
 * A lot is posted as its photos (an album when there are several), followed by a text message
 * with the lot info and the buttons. Telegram can't attach buttons to an album, so the text
 * message is the one that's edited later (bids, countdown, closing).
 * Used for the wizard preview (admin DM) and for publishing (group).
 *
 * If the text message fails, the photos are removed again so a retry starts clean.
 */
export async function sendLotPost(api: Api, chatId: number, post: LotPost): Promise<LotPostResult> {
  if (!post.images.length) throw new Error('lot has no images');
  const photoMessages =
    post.images.length === 1
      ? [await api.sendPhoto(chatId, photoSource(post.images[0]))]
      : await api.sendMediaGroup(chatId, post.images.map((i) => InputMediaBuilder.photo(photoSource(i))));
  const photoMessageIds = photoMessages.map((m) => m.message_id);
  try {
    const m = await api.sendMessage(chatId, post.text, {
      parse_mode: 'HTML',
      reply_markup: post.keyboard,
      link_preview_options: { is_disabled: true },
    });
    return { messageId: m.message_id, photoMessageIds, photos: photoMessages.map((p) => largestPhoto('photo' in p ? p.photo : undefined)) };
  } catch (err) {
    await deleteMessagesQuietly(api, chatId, photoMessageIds);
    throw err;
  }
}

/** Best-effort removal of messages (e.g. a post of a lot cancelled mid-publish). */
export async function deleteMessagesQuietly(api: Api, chatId: number, ids: number[]): Promise<void> {
  if (!ids.length) return;
  await api.deleteMessages(chatId, ids).catch(() => undefined);
}
