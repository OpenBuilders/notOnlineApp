import type { Api } from 'grammy';
import { AuctionWithLeader, toLotView } from '../auctions/auctions.service';
import { fromDbId } from '../common/telegram-id';
import { isNotModified } from '../common/telegram-errors';
import { renderControl } from '../render/control-message';

/**
 * The single place that edits a lot post in the group. Bids, the countdown and closing all go
 * through here (bids/countdown via the rate-limited edit queue).
 *
 * The photos are a separate message above; only the text message (text + keyboard) is edited.
 */
export class ControlMessageEditor {
  constructor(
    private readonly api: Api,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Re-render from the auction row and edit. No-op if the lot was never posted. */
  async refresh(a: AuctionWithLeader): Promise<void> {
    if (a.chatId === null || a.controlMessageId === null) return;
    const r = renderControl(a.id, a.status, toLotView(a), this.now());
    try {
      await this.api.editMessageText(fromDbId(a.chatId), a.controlMessageId, r.text, {
        parse_mode: 'HTML',
        reply_markup: r.keyboard,
        link_preview_options: { is_disabled: true },
      });
    } catch (err) {
      if (!isNotModified(err)) throw err;
    }
  }
}
