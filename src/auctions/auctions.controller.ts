import { Controller, Get, NotFoundException, Param, ParseIntPipe } from '@nestjs/common';
import { lotDescriptionHtml, stripEmoji } from '../common/html';
import { countedBid } from '../bidding/roll-back-lead';
import { toCents } from '../common/money';
import { nextBidCents } from '../domain/pricing';
import { AuctionMediaType, AuctionStatus, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

const select = {
  id: true,
  title: true,
  description: true,
  status: true,
  currentPriceUsd: true,
  bidStepPct: true,
  bidCount: true,
  endsAt: true,
  images: {
    select: { sourceUrl: true, mediaType: true },
    orderBy: { position: 'asc' },
  },
} satisfies Prisma.AuctionSelect;
type Row = Prisma.AuctionGetPayload<{ select: typeof select }>;

const bidSelect = {
  bidderUsername: true,
  bidderFirstName: true,
  amountUsd: true,
  createdAt: true,
} satisfies Prisma.BidSelect;
type BidRow = Prisma.BidGetPayload<{ select: typeof bidSelect }>;

export interface AuctionPriceDto {
  id: number;
  /** First line of the lot text, plain text, emoji removed. */
  title: string;
  /**
   * The rest of the lot text as HTML keeping only <b> and <i> (other formatting and links dropped,
   * emoji removed, text HTML-escaped); null if there's nothing after the title.
   */
  description: string | null;
  status: AuctionStatus;
  /** Current price in USD (start price while there are no bids). */
  currentPriceUsd: number;
  /** What the next bid would be; null once the auction isn't live. */
  nextBidUsd: number | null;
  bidCount: number;
  endsAt: string | null;
  /** Public source URLs, ordered for the product carousel. */
  images: string[];
  /** Public lot media, ordered for clients that render both photos and videos. */
  media: { type: AuctionMediaType; sourceUrl: string }[];
}

/** A bid as it was placed. `createdAt` is an ISO timestamp so clients can render a live “5 min ago”. */
export interface AuctionBidDto {
  /** Username snapshot from Telegram, without the @ prefix; null when the bidder has no public username. */
  telegramUsername: string | null;
  /** Useful fallback when Telegram has no username. */
  bidderFirstName: string;
  amountUsd: number;
  createdAt: string;
}

function toDto(a: Row): AuctionPriceDto {
  const cents = toCents(a.currentPriceUsd);
  return {
    id: a.id,
    title: stripEmoji(a.title),
    description: lotDescriptionHtml(a.description),
    status: a.status,
    currentPriceUsd: cents / 100,
    nextBidUsd: a.status === AuctionStatus.live ? nextBidCents(cents, a.bidStepPct.toNumber()) / 100 : null,
    bidCount: a.bidCount,
    endsAt: a.endsAt?.toISOString() ?? null,
    // Keep the existing photo-only field stable for current web clients. New clients use `media`
    // to render video items correctly instead of attempting to put an MP4 in an <img> element.
    images: a.images.flatMap((image) => (image.mediaType === AuctionMediaType.photo && image.sourceUrl ? [image.sourceUrl] : [])),
    media: a.images.flatMap((image) => (image.sourceUrl ? [{ type: image.mediaType, sourceUrl: image.sourceUrl }] : [])),
  };
}

function bidToDto(bid: BidRow): AuctionBidDto {
  return {
    telegramUsername: bid.bidderUsername,
    bidderFirstName: bid.bidderFirstName,
    amountUsd: toCents(bid.amountUsd) / 100,
    createdAt: bid.createdAt.toISOString(),
  };
}

/** Read-only price API. Drafts are never exposed. */
@Controller('auctions')
export class AuctionsController {
  constructor(private readonly prisma: PrismaService) {}

  /** GET /auctions/live — all ongoing auctions, ending soonest first. */
  @Get('live')
  async live(): Promise<AuctionPriceDto[]> {
    const rows = await this.prisma.auction.findMany({
      where: { status: AuctionStatus.live },
      orderBy: { endsAt: 'asc' },
      select,
    });
    return rows.map(toDto);
  }

  /** GET /auctions/:id/bids — bid history, newest first, without bids whose Stars were refunded. */
  @Get(':id/bids')
  async bids(@Param('id', ParseIntPipe) id: number): Promise<AuctionBidDto[]> {
    const auction = await this.prisma.auction.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!auction || auction.status === AuctionStatus.draft) throw new NotFoundException('Auction not found');

    const bids = await this.prisma.bid.findMany({
      where: { auctionId: id, ...countedBid },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: bidSelect,
    });
    return bids.map(bidToDto);
  }

  /** GET /auctions/:id — price of one auction. */
  @Get(':id')
  async one(@Param('id', ParseIntPipe) id: number): Promise<AuctionPriceDto> {
    const a = await this.prisma.auction.findUnique({ where: { id }, select });
    if (!a || a.status === AuctionStatus.draft) throw new NotFoundException('Auction not found');
    return toDto(a);
  }
}
