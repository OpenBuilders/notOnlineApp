import { Controller, Get, NotFoundException, Param, ParseIntPipe } from '@nestjs/common';
import { lotDescriptionHtml, stripEmoji } from '../common/html';
import { toCents } from '../common/money';
import { nextBidCents } from '../domain/pricing';
import { AuctionStatus, Prisma } from '../generated/prisma/client';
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
} satisfies Prisma.AuctionSelect;
type Row = Prisma.AuctionGetPayload<{ select: typeof select }>;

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

  /** GET /auctions/:id — price of one auction. */
  @Get(':id')
  async one(@Param('id', ParseIntPipe) id: number): Promise<AuctionPriceDto> {
    const a = await this.prisma.auction.findUnique({ where: { id }, select });
    if (!a || a.status === AuctionStatus.draft) throw new NotFoundException('Auction not found');
    return toDto(a);
  }
}
