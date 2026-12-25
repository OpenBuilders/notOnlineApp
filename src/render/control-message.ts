import { InlineKeyboard } from 'grammy';
import { escapeHtml } from '../common/html';
import { formatUsd } from '../common/money';
import { formatDuration, formatRemaining } from '../domain/format';
import { nextBidCents } from '../domain/pricing';

/** Everything the control message shows. Built from a DB row or from a wizard draft. */
export interface LotView {
  title: string;
  /** The lot text as Telegram HTML; null on older lots, which show the title in bold instead. */
  descriptionHtml: string | null;
  startPriceCents: number;
  currentPriceCents: number;
  bidStepPct: number;
  bidCount: number;
  leader: { username: string | null; firstName: string } | null;
  /** null before publishing (preview) — the duration is shown instead. */
  endsAt: Date | null;
  durationMinutes: number;
}

export function leaderName(l: { username: string | null; firstName: string }): string {
  return l.username ? `@${l.username}` : l.firstName;
}

export function nextPriceCents(v: Pick<LotView, 'currentPriceCents' | 'bidStepPct'>): number {
  return nextBidCents(v.currentPriceCents, v.bidStepPct);
}

/** The lot text, followed by an empty line. */
function renderHead(v: LotView): string[] {
  return [v.descriptionHtml ?? `<b>${escapeHtml(v.title)}</b>`, ''];
}

/** Telegram custom emoji (HTML parse_mode); the inner char is the fallback where custom emoji can't render. */
const customEmoji = (id: string, fallback: string) => `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>`;
export const EMOJI_PRICE = customEmoji('5355301713865645841', '💰');
export const EMOJI_LEADER = customEmoji('5336839569310523751', '👑');
export const EMOJI_TIMER = customEmoji('5336854395537629179', '⏳');
/** Four-piece divider: left cap, two middles, right cap. */
export const EMOJI_DIVIDER = ['5273928391597274206', '5271736171569917267', '5271736171569917267', '5273940889952101881']
  .map((id) => customEmoji(id, '⎯️'))
  .join('');

const plural = (n: number) => `${n} ${n === 1 ? 'bid' : 'bids'}`;

/** Live (or preview, when endsAt is null) control message text. */
export function renderControlText(v: LotView, now: Date): string {
  const lines = renderHead(v);
  if (v.bidCount > 0 && v.leader) {
    lines.push(`${EMOJI_PRICE} Current bid: <b>${formatUsd(v.currentPriceCents)}</b> · ${plural(v.bidCount)}`);
    lines.push(`${EMOJI_LEADER} Leader: ${escapeHtml(leaderName(v.leader))}`);
  } else {
    lines.push(`${EMOJI_PRICE} Starting price: <b>${formatUsd(v.startPriceCents)}</b>`);
    lines.push(`${EMOJI_LEADER} No bids yet`);
  }
  lines.push(
    v.endsAt
      ? `${EMOJI_TIMER} Ends in <b>${formatRemaining(v.endsAt.getTime() - now.getTime())}</b>`
      : `${EMOJI_TIMER} Runs for <b>${formatDuration(v.durationMinutes)}</b> after publishing`,
  );
  return lines.join('\n');
}

export function renderClosedText(v: LotView): string {
  const lines = renderHead(v);
  if (v.bidCount > 0 && v.leader) {
    lines.push(`🏁 <b>Sold for ${formatUsd(v.currentPriceCents)}</b>`);
    lines.push(`${EMOJI_LEADER} Winner: ${escapeHtml(leaderName(v.leader))} · ${plural(v.bidCount)}`);
  } else {
    lines.push('🏁 <b>Closed without bids</b>');
  }
  return lines.join('\n');
}

export function renderCancelledText(v: LotView): string {
  return [...renderHead(v), '✖️ <b>Auction cancelled</b>'].join('\n');
}

export type ControlStatus = 'draft' | 'scheduled' | 'live' | 'closed' | 'cancelled' | 'sold';

export interface RenderedControl {
  /** HTML text of the lot message (sent below the photos). */
  text: string;
  /** Absent → the message has no buttons (editing without reply_markup removes them). */
  keyboard?: InlineKeyboard;
}

/**
 * The lot message in the group (below the photos), by status. Only `live` has buttons: Bid, and
 * “Join to bid” (`joinUrl`) for people without a deposit.
 */
export function renderControl(auctionId: number, status: ControlStatus, v: LotView, now: Date, joinUrl?: string): RenderedControl {
  switch (status) {
    case 'live': {
      const keyboard = renderBidKeyboard(v, bidCallbackData(auctionId, nextPriceCents(v)));
      if (joinUrl) keyboard.row().url('Join to bid', joinUrl);
      return { text: renderControlText(v, now), keyboard };
    }
    case 'closed':
    case 'sold':
      return { text: renderClosedText(v) };
    case 'cancelled':
      return { text: renderCancelledText(v) };
    default:
      return { text: renderControlText(v, now) };
  }
}

/** callback_data carries the price the user saw, so a stale press can be rejected. */
export const bidCallbackData = (auctionId: number, expectedCents: number) => `bid:${auctionId}:${expectedCents}`;
export const BID_CALLBACK_RE = /^bid:(\d+):(\d+)$/;

export function renderBidKeyboard(v: LotView, callbackData: string): InlineKeyboard {
  return new InlineKeyboard().text(`Bid ${formatUsd(nextPriceCents(v))}`, callbackData);
}
