import { InlineKeyboard } from 'grammy';
import { escapeHtml } from '../common/html';
import { formatUsd } from '../common/money';
import { formatDuration, formatRemaining } from '../domain/format';
import { nextBidCents } from '../domain/pricing';
import type { Property } from '../domain/parsers';

/** Everything the control message shows. Built from a DB row or from a wizard draft. */
export interface LotView {
  title: string;
  properties: Property[];
  detailsUrl: string | null;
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

function renderHead(v: LotView): string[] {
  const lines: string[] = [`<b>${escapeHtml(v.title)}</b>`];
  if (v.properties.length) {
    lines.push('');
    for (const p of v.properties) lines.push(`• <b>${escapeHtml(p.key)}:</b> ${escapeHtml(p.value)}`);
  }
  lines.push('');
  return lines;
}

function renderDetails(v: LotView): string[] {
  return v.detailsUrl ? [`🔗 <a href="${escapeHtml(v.detailsUrl)}">Details</a>`] : [];
}

const plural = (n: number) => `${n} ${n === 1 ? 'bid' : 'bids'}`;

/** Live (or preview, when endsAt is null) control message text. */
export function renderControlText(v: LotView, now: Date): string {
  const lines = renderHead(v);
  if (v.bidCount > 0 && v.leader) {
    lines.push(`💰 Current bid: <b>${formatUsd(v.currentPriceCents)}</b>`);
    lines.push(`👑 Leader: ${escapeHtml(leaderName(v.leader))} · ${plural(v.bidCount)}`);
  } else {
    lines.push(`💰 Starting price: <b>${formatUsd(v.startPriceCents)}</b>`);
    lines.push('👑 No bids yet');
  }
  lines.push(
    v.endsAt
      ? `⏳ Ends in <b>${formatRemaining(v.endsAt.getTime() - now.getTime())}</b>`
      : `⏳ Runs for <b>${formatDuration(v.durationMinutes)}</b> after publishing`,
  );
  lines.push(...renderDetails(v));
  return lines.join('\n');
}

export function renderClosedText(v: LotView): string {
  const lines = renderHead(v);
  if (v.bidCount > 0 && v.leader) {
    lines.push(`🏁 <b>Sold for ${formatUsd(v.currentPriceCents)}</b>`);
    lines.push(`👑 Winner: ${escapeHtml(leaderName(v.leader))} · ${plural(v.bidCount)}`);
  } else {
    lines.push('🏁 <b>Closed without bids</b>');
  }
  lines.push(...renderDetails(v));
  return lines.join('\n');
}

export function renderCancelledText(v: LotView): string {
  return [...renderHead(v), '✖️ <b>Auction cancelled</b>', ...renderDetails(v)].join('\n');
}

export type ControlStatus = 'draft' | 'scheduled' | 'live' | 'closed' | 'cancelled';

/** Which photo of how many the post shows; drives the ◀ i/n ▶ carousel row. */
export interface Gallery {
  index: number;
  count: number;
}

export interface RenderedControl {
  /** HTML caption of the lot's photo message. */
  text: string;
  /** Absent → the message has no buttons (editing without reply_markup removes them). */
  keyboard?: InlineKeyboard;
}

/**
 * The lot post in the group, by status: one photo message whose caption is the lot text.
 * Every status keeps the photo carousel (if there are several photos); only `live` has a Bid button.
 */
export function renderControl(
  auctionId: number,
  status: ControlStatus,
  v: LotView,
  now: Date,
  gallery: Gallery = { index: 0, count: 1 },
): RenderedControl {
  const nav = (kb: InlineKeyboard) => addGalleryRow(kb, gallery, (i) => galleryCallbackData(auctionId, i));
  switch (status) {
    case 'live':
      return {
        text: renderControlText(v, now),
        keyboard: addBidButton(nav(new InlineKeyboard()), v, bidCallbackData(auctionId, nextPriceCents(v))),
      };
    case 'closed':
      return { text: renderClosedText(v), keyboard: emptyToUndefined(nav(new InlineKeyboard())) };
    case 'cancelled':
      return { text: renderCancelledText(v), keyboard: emptyToUndefined(nav(new InlineKeyboard())) };
    default:
      return { text: renderControlText(v, now), keyboard: emptyToUndefined(nav(new InlineKeyboard())) };
  }
}

const emptyToUndefined = (kb: InlineKeyboard) => (kb.inline_keyboard.flat().length ? kb : undefined);

/** callback_data carries the price the user saw, so a stale press can be rejected. */
export const bidCallbackData = (auctionId: number, expectedCents: number) => `bid:${auctionId}:${expectedCents}`;
export const BID_CALLBACK_RE = /^bid:(\d+):(\d+)$/;

/** Carousel buttons carry the photo index to show. */
export const galleryCallbackData = (auctionId: number, index: number) => `pic:${auctionId}:${index}`;
export const GALLERY_CALLBACK_RE = /^pic:(\d+):(\d+)$/;

/** Wrap-around index of the photo ◀ / ▶ lead to. */
export const galleryStep = (g: Gallery, delta: 1 | -1) => (g.index + delta + g.count) % g.count;

/** ◀ i/n ▶ row (nothing for a single photo). The counter re-shows the current photo (no-op). */
export function addGalleryRow(kb: InlineKeyboard, g: Gallery, data: (index: number) => string): InlineKeyboard {
  if (g.count < 2) return kb;
  return kb
    .text('◀', data(galleryStep(g, -1)))
    .text(`${g.index + 1}/${g.count}`, data(g.index))
    .text('▶', data(galleryStep(g, 1)));
}

export function addBidButton(kb: InlineKeyboard, v: LotView, callbackData: string): InlineKeyboard {
  const rows = kb.inline_keyboard;
  if (rows.length && rows[rows.length - 1].length) kb.row(); // own row, below the carousel
  return kb.text(`Bid ${formatUsd(nextPriceCents(v))}`, callbackData);
}

export function renderBidKeyboard(v: LotView, callbackData: string): InlineKeyboard {
  return addBidButton(new InlineKeyboard(), v, callbackData);
}
