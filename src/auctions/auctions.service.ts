import { fromCents, toCents } from '../common/money';
import { AuctionStatus, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { Gallery, LotView } from '../render/control-message';
import {
  AuctionImageUploadError,
  type AuctionImageStorage,
  type TelegramAuctionImage,
} from '../storage/auction-image-storage';

type PublicUrlAuctionImage = { sourceUrl: string };
type NewAuctionImage = TelegramAuctionImage | PublicUrlAuctionImage;

export interface NewAuctionInput {
  title: string;
  /** Photos received from Telegram, or a public URL for a lot imported directly into the DB. */
  images: NewAuctionImage[];
  /** The lot text as Telegram HTML; `title` is its first line. */
  descriptionHtml: string;
  startPriceCents: number;
  bidStepPct: number;
  durationMinutes: number;
  createdByUserId: number;
}

const CANCELLABLE: AuctionStatus[] = [AuctionStatus.draft, AuctionStatus.scheduled, AuctionStatus.live];

/** What rendering a lot post needs: the leader and the photos (for the carousel). */
const withLeader = {
  leader: true,
  images: { orderBy: { position: 'asc' } },
} satisfies Prisma.AuctionInclude;
export type AuctionWithLeader = Prisma.AuctionGetPayload<{ include: typeof withLeader }>;

export type CancelResult =
  | { ok: true; previousStatus: AuctionStatus; auction: AuctionWithLeader }
  | { ok: false; reason: 'not_found' | 'not_cancellable'; status?: AuctionStatus };

export class AuctionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly imageStorage: AuctionImageStorage,
  ) {}

  /**
   * `publish`: status=scheduled with starts_at=now — the publisher posts it to the group and
   * sets ends_at = posted time + duration. `draft`: kept until /publish <id>.
   */
  async create(input: NewAuctionInput, mode: 'draft' | 'publish', now = new Date()) {
    const price = fromCents(input.startPriceCents);
    // Persist first, so Spaces keys contain a durable auction id. It stays a draft until
    // every Telegram photo has a public URL, therefore the publisher never sees a partial lot.
    const auction = await this.prisma.auction.create({
      data: {
        status: AuctionStatus.draft,
        startsAt: null,
        title: input.title,
        description: input.descriptionHtml,
        startPriceUsd: price,
        currentPriceUsd: price,
        bidStepPct: new Prisma.Decimal(input.bidStepPct),
        durationMinutes: input.durationMinutes,
        createdByUserId: input.createdByUserId,
        images: {
          create: input.images.map((image, position) =>
            'sourceUrl' in image
              ? { position, sourceUrl: image.sourceUrl }
              : { position, fileId: image.fileId, fileUniqueId: image.fileUniqueId },
          ),
        },
      },
    });

    const uploadedKeys: string[] = [];
    try {
      for (const [position, image] of input.images.entries()) {
        // Directly-created lots can already have a public source URL. Bot-uploaded photos
        // are copied from Telegram to Spaces and then published from the CDN URL instead.
        if ('sourceUrl' in image) continue;
        const stored = await this.imageStorage.upload(auction.id, position, image);
        uploadedKeys.push(stored.key);
        await this.prisma.auctionImage.update({
          where: { auctionId_position: { auctionId: auction.id, position } },
          data: { sourceUrl: stored.sourceUrl },
        });
      }

      await this.prisma.auction.update({
        where: { id: auction.id },
        data: mode === 'publish' ? { status: AuctionStatus.scheduled, startsAt: now } : {},
      });
      return this.prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
    } catch (error) {
      // Avoid orphaned public objects if downloading or saving any later image failed.
      await Promise.allSettled(uploadedKeys.map((key) => this.imageStorage.delete(key)));
      await this.prisma.auction.delete({ where: { id: auction.id } }).catch(() => undefined);
      if (error instanceof AuctionImageUploadError) throw error;
      throw new AuctionImageUploadError();
    }
  }

  list(limit = 20) {
    return this.prisma.auction.findMany({ orderBy: { id: 'desc' }, take: limit, include: withLeader });
  }

  findById(id: number) {
    return this.prisma.auction.findUnique({ where: { id }, include: withLeader });
  }

  /** draft → scheduled (starts now). Returns false if it isn't a draft. */
  async publishDraft(id: number, now = new Date()): Promise<boolean> {
    const r = await this.prisma.auction.updateMany({
      where: { id, status: AuctionStatus.draft },
      data: { status: AuctionStatus.scheduled, startsAt: now },
    });
    return r.count === 1;
  }

  /** Set the photo the lot post should show. Returns false if it already shows that one. */
  async showImage(id: number, index: number): Promise<boolean> {
    const r = await this.prisma.auction.updateMany({ where: { id, shownImage: { not: index } }, data: { shownImage: index } });
    return r.count === 1;
  }

  async cancel(id: number, now = new Date()): Promise<CancelResult> {
    const a = await this.findById(id);
    if (!a) return { ok: false, reason: 'not_found' };
    if (!CANCELLABLE.includes(a.status)) return { ok: false, reason: 'not_cancellable', status: a.status };
    // Conditional update: loses cleanly if the closer/publisher changed the status meanwhile.
    const r = await this.prisma.auction.updateMany({
      where: { id, status: a.status },
      data: { status: AuctionStatus.cancelled, closedAt: now },
    });
    if (r.count !== 1) return this.cancel(id, now);
    return { ok: true, previousStatus: a.status, auction: a };
  }
}

export function toLotView(a: AuctionWithLeader): LotView {
  return {
    title: a.title,
    descriptionHtml: a.description,
    startPriceCents: toCents(a.startPriceUsd),
    currentPriceCents: toCents(a.currentPriceUsd),
    bidStepPct: a.bidStepPct.toNumber(),
    bidCount: a.bidCount,
    leader: a.leader ? { username: a.leader.username, firstName: a.leader.firstName } : null,
    endsAt: a.endsAt,
    durationMinutes: a.durationMinutes,
  };
}

/** Carousel position of a lot post (index clamped, in case images changed in the DB). */
export function galleryOf(a: { shownImage: number; images: unknown[] }): Gallery {
  const count = Math.max(a.images.length, 1);
  return { index: Math.min(a.shownImage, count - 1), count };
}
