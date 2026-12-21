import { Api, InlineKeyboard, InputMediaBuilder } from 'grammy';
import type { PhotoSize } from 'grammy/types';
import type { AuctionMediaType } from '../storage/auction-image-storage';

export interface LotPostMedia {
  /** Omitted only by legacy rows, which are all photos. */
  mediaType?: AuctionMediaType;
  fileId?: string | null;
  sourceUrl?: string | null;
}

export interface LotPost {
  /** All photos/videos of the lot, in order (a lot always has at least one). */
  images: LotPostMedia[];
  /** HTML text of the lot message. */
  text: string;
  keyboard?: InlineKeyboard;
}

export interface LotPostResult {
  /** The text message with the lot info and buttons — the one that gets edited. */
  messageId: number;
  /** The photo/video message(s) above it. */
  photoMessageIds: number[];
  /** Telegram identifiers in order — cached after a URL-backed item is posted. */
  media: ({ fileId: string; fileUniqueId: string } | undefined)[];
}

export const largestPhoto = (sizes: PhotoSize[] | undefined) => {
  const photo = sizes?.[sizes.length - 1];
  return photo ? { fileId: photo.file_id, fileUniqueId: photo.file_unique_id } : undefined;
};

/** Telegram posts retain the original media; public URLs are for the API and website. */
export function mediaSource(i: LotPostMedia): string {
  const s = i.fileId ?? i.sourceUrl;
  if (!s) throw new Error('lot media has neither file_id nor source_url');
  return s;
}

const isVideo = (media: LotPostMedia) => media.mediaType === 'video';

function mediaInput(media: LotPostMedia) {
  const source = mediaSource(media);
  return isVideo(media) ? InputMediaBuilder.video(source) : InputMediaBuilder.photo(source);
}

/**
 * A lot is posted as its media (an album when there are several), followed by a text message
 * with the lot info and the buttons. Telegram can't attach buttons to an album, so the text
 * message is the one that's edited later (bids, countdown, closing).
 * Used for the wizard preview (admin DM) and for publishing (group).
 *
 * If the text message fails, the photos are removed again so a retry starts clean.
 */
export async function sendLotPost(api: Api, chatId: number, post: LotPost): Promise<LotPostResult> {
  if (!post.images.length) throw new Error('lot has no media');
  const mediaMessages =
    post.images.length === 1
      ? [
        isVideo(post.images[0])
          ? await api.sendVideo(chatId, mediaSource(post.images[0]))
          : await api.sendPhoto(chatId, mediaSource(post.images[0])),
      ]
      : await api.sendMediaGroup(chatId, post.images.map(mediaInput));
  const photoMessageIds = mediaMessages.map((m) => m.message_id);
  try {
    const m = await api.sendMessage(chatId, post.text, {
      parse_mode: 'HTML',
      reply_markup: post.keyboard,
      link_preview_options: { is_disabled: true },
    });
    return {
      messageId: m.message_id,
      photoMessageIds,
      media: mediaMessages.map((message) => {
        if ('video' in message) return { fileId: message.video.file_id, fileUniqueId: message.video.file_unique_id };
        if ('photo' in message) return largestPhoto(message.photo);
        return undefined;
      }),
    };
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
