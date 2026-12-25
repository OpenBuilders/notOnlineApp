import { fromCents, toCents } from '../common/money';
import { AuctionStatus, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { withDeadlockRetry } from '../prisma/retry';
import type { LotView } from '../render/control-message';
import {
  AuctionImageUploadError,
  type AuctionImageStorage,
  type AuctionMediaType,
  type TelegramAuctionMedia,
} from '../storage/auction-image-storage';

export type PublicUrlAuctionMedia = { sourceUrl: string; mediaType?: AuctionMediaType };
export type NewAuctionMedia = TelegramAuctionMedia | PublicUrlAuctionMedia;

export interface NewAuctionInput {
  title: string;
  /** Photos/videos received from Telegram, or public URLs for a lot imported directly into the DB. */
  images: NewAuctionMedia[];
  /** The lot text as Telegram HTML; `title` is its first line. */
  descriptionHtml: string;
  startPriceCents: number;
  bidStepPct: number;
  durationMinutes: number;
  createdByUserId: number;
}

const CANCELLABLE: AuctionStatus[] = [AuctionStatus.draft, AuctionStatus.scheduled, AuctionStatus.live];

/** What rendering a lot message needs: the leader. */
const withLeader = { leader: true } satisfies Prisma.AuctionInclude;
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
              ? { position, sourceUrl: image.sourceUrl, mediaType: image.mediaType ?? 'photo' }
              : {
                position,
                fileId: image.fileId,
                fileUniqueId: image.fileUniqueId,
                mediaType: image.mediaType ?? 'photo',
              },
          ),
        },
      },
    });

    const uploadedKeys: string[] = [];
    try {
      for (const [position, image] of input.images.entries()) {
        // Directly-created lots can already have a public source URL. Bot-uploaded media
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

  /** Whether any auction is live right now. */
  async hasLive(): Promise<boolean> {
    return (await this.prisma.auction.count({ where: { status: AuctionStatus.live }, take: 1 })) > 0;
  }

  /** Live lots (ending soonest first), then scheduled ones. */
  async liveAndUpcoming() {
    const live = await this.prisma.auction.findMany({ where: { status: AuctionStatus.live }, orderBy: { endsAt: 'asc' }, take: 10 });
    const upcoming = await this.prisma.auction.findMany({ where: { status: AuctionStatus.scheduled }, orderBy: { startsAt: 'asc' }, take: 10 });
    return [...live, ...upcoming];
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

  /** closed → sold: the auction is finished, so it no longer blocks withdrawals. Null if it isn't a closed lot with a winner. */
  async markSold(id: number, now = new Date()) {
    const r = await this.prisma.auction.updateMany({
      where: { id, status: AuctionStatus.closed, leaderUserId: { not: null } },
      data: { status: AuctionStatus.sold, soldAt: now },
    });
    if (r.count !== 1) return null;
    return this.prisma.auction.findUniqueOrThrow({ where: { id }, include: { ...withLeader, winnerDeposit: true } });
  }

  async cancel(id: number, now = new Date()): Promise<CancelResult> {
    const a = await this.findById(id);
    if (!a) return { ok: false, reason: 'not_found' };
    if (!CANCELLABLE.includes(a.status)) return { ok: false, reason: 'not_cancellable', status: a.status };
    // Conditional update: loses cleanly if the closer/publisher changed the status meanwhile.
    // The leader's deposit is released with it, so they can bid elsewhere or withdraw.
    const cancelled = await withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const r = await tx.auction.updateMany({
          where: { id, status: a.status },
          data: { status: AuctionStatus.cancelled, closedAt: now },
        });
        if (r.count !== 1) return false;
        await tx.deposit.updateMany({ where: { backingAuctionId: id }, data: { backingAuctionId: null } });
        return true;
      }),
    );
    if (!cancelled) return this.cancel(id, now);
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
