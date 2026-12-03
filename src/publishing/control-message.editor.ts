import type { Api } from 'grammy';
import { AuctionWithLeader, galleryOf, toLotView } from '../auctions/auctions.service';
import { fromDbId } from '../common/telegram-id';
import { isNotModified } from '../common/telegram-errors';
import { renderControl } from '../render/control-message';
import { largestPhoto, showLotPhoto } from '../bot/lot-post';

/** Called after a photo sent by URL got a Telegram file_id, so it can be cached. */
export type CachePhoto = (imageId: number, photo: { fileId: string; fileUniqueId: string }) => Promise<void>;

/**
 * The single place that edits a lot post in the group. Bids, the countdown, closing and the
 * photo carousel all go through here (bids/countdown/carousel via the rate-limited edit queue).
 *
 * The post is a photo with an HTML caption. When the wanted photo (auctions.shown_image) differs
 * from the one on screen, the media is swapped (editMessageMedia, caption + keyboard included);
 * otherwise only the caption and keyboard are edited.
 */
export class ControlMessageEditor {
  /** Photo index currently on screen per lot, as far as this process knows. */
  private readonly onScreen = new Map<number, number>();

  constructor(
    private readonly api: Api,
    private readonly now: () => Date = () => new Date(),
    private readonly cachePhoto?: CachePhoto,
  ) {}

  /** Re-render from the auction row and edit. No-op if the lot was never posted. */
  async refresh(a: AuctionWithLeader): Promise<void> {
    if (a.chatId === null || a.controlMessageId === null) return;
    const gallery = galleryOf(a);
    const r = renderControl(a.id, a.status, toLotView(a), this.now(), gallery);
    const chatId = fromDbId(a.chatId);
    // Unknown after a restart: a freshly published post shows photo 0; otherwise re-send the photo.
    const shown = this.onScreen.get(a.id) ?? 0;
    const image = a.images[gallery.index];
    try {
      if (image && shown !== gallery.index) {
        const m = await showLotPhoto(this.api, chatId, a.controlMessageId, { image, text: r.text, keyboard: r.keyboard });
        const photo = m === true ? undefined : largestPhoto(m.photo);
        if (!image.fileId && photo) await this.cachePhoto?.(image.id, photo);
      } else {
        await this.api.editMessageCaption(chatId, a.controlMessageId, {
          caption: r.text,
          parse_mode: 'HTML',
          reply_markup: r.keyboard,
        });
      }
    } catch (err) {
      if (!isNotModified(err)) throw err;
    }
    this.onScreen.set(a.id, gallery.index);
  }
}
