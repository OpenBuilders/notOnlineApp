import type { Api } from 'grammy';
import { toLotView } from '../auctions/auctions.service';
import { escapeHtml } from '../common/html';
import { messageLink } from '../common/message-link';
import { describeTelegramError, retryAfterSeconds } from '../common/telegram-errors';
import { fromDbId } from '../common/telegram-id';
import { formatRemaining } from '../domain/format';
import { AuctionStatus } from '../generated/prisma/client';
import type { BotLogger } from '../bot/bot.deps';
import { deleteMessagesQuietly, sendLotPost } from '../bot/lot-post';
import type { Notifier } from '../bot/notifier';
import type { PrismaService } from '../prisma/prisma.service';
import { renderControl } from '../render/control-message';
import { lotTitleHtml } from '../common/entities-html';

export interface PublisherDeps {
  prisma: PrismaService;
  api: Api;
  notifier: Notifier;
  groupChatId: number;
  adminIds: number[];
  logger: BotLogger;
  joinUrl: () => string;
  now?: () => Date;
}

/** A lot must have at least this long left when posted, or it isn't published. */
export const MIN_RUNTIME_MS = 60_000;
/** A claim (published_at set, still scheduled) older than this is from a crashed run. */
export const STALE_CLAIM_MS = 2 * 60_000;
const BATCH = 10;
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;

/**
 * Posts due `scheduled` lots to the group and turns them `live`.
 *
 * Exactly-once posting: a lot is claimed by setting published_at (conditional UPDATE), posted,
 * then finalised with another conditional UPDATE (status still scheduled). A failed post leaves
 * nothing behind (sendLotPost removes the photos if the text message fails); the claim is
 * released for a retry with backoff. If the lot was cancelled while posting, the fresh post is deleted.
 */
export class Publisher {
  private readonly now: () => Date;
  private readonly retryAt = new Map<number, { at: number; attempts: number }>();
  private readonly failureNotified = new Set<number>();

  constructor(private readonly d: PublisherDeps) {
    this.now = d.now ?? (() => new Date());
  }

  /** One scheduler tick. Returns the number of lots published. */
  async runOnce(): Promise<number> {
    const now = this.now();
    await this.releaseStaleClaims(now);
    const due = await this.d.prisma.auction.findMany({
      where: { status: AuctionStatus.scheduled, startsAt: { lte: now }, publishedAt: null },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
      select: { id: true },
    });
    let published = 0;
    for (const { id } of due) {
      const retry = this.retryAt.get(id);
      if (retry && retry.at > now.getTime()) continue;
      if (await this.publish(id)) published++;
    }
    return published;
  }

  private async releaseStaleClaims(now: Date) {
    const r = await this.d.prisma.auction.updateMany({
      where: { status: AuctionStatus.scheduled, publishedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } },
      data: { publishedAt: null },
    });
    if (r.count) this.d.logger.warn({ count: r.count }, 'released stale publish claims (crashed mid-publish?)');
  }

  private async publish(id: number): Promise<boolean> {
    const { prisma, api, groupChatId, logger } = this.d;
    const now = this.now();

    const claim = await prisma.auction.updateMany({
      where: { id, status: AuctionStatus.scheduled, publishedAt: null },
      data: { publishedAt: now },
    });
    if (claim.count !== 1) return false;

    const a = await prisma.auction.findUniqueOrThrow({
      where: { id },
      include: { leader: true, createdBy: true, images: { orderBy: { position: 'asc' } } },
    });
    const notifyIds = a.createdBy ? [fromDbId(a.createdBy.telegramId)] : this.d.adminIds;
    const label = `#${a.id} “${lotTitleHtml(a)}”`;

    // Lots inserted straight into the DB aren't validated by the wizard.
    const problem =
      a.images.length === 0 ? 'it has no images'
      : a.images.length > 1 && a.images.some((image) => image.mediaType === 'animation') ? 'an animation must be the only media item'
      : a.endsAt && a.endsAt.getTime() < now.getTime() + MIN_RUNTIME_MS ? `its ends_at (${a.endsAt.toISOString()}) has already passed`
      : null;
    if (problem) {
      await prisma.auction.updateMany({
        where: { id, status: AuctionStatus.scheduled },
        data: { status: AuctionStatus.cancelled, closedAt: now, publishedAt: null },
      });
      logger.warn({ auctionId: id, problem }, 'lot not published, cancelled');
      await this.d.notifier.dm(notifyIds, `⚠️ Lot ${label} was not published: ${problem}. It has been cancelled.`);
      return false;
    }

    const endsAt = a.endsAt ?? new Date(now.getTime() + a.durationMinutes * 60_000);
    const view = { ...toLotView(a), endsAt };
    const control = renderControl(a.id, AuctionStatus.live, view, now, this.d.joinUrl());

    let posted;
    try {
      posted = await sendLotPost(api, groupChatId, {
        images: a.images,
        text: control.text,
        keyboard: control.keyboard,
      });
    } catch (err) {
      const cause = err;
      await prisma.auction.updateMany({
        where: { id, status: AuctionStatus.scheduled, publishedAt: now },
        data: { publishedAt: null },
      });
      const prev = this.retryAt.get(id);
      const attempts = (prev?.attempts ?? 0) + 1;
      const backoff = Math.max(
        (retryAfterSeconds(cause) ?? 0) * 1000,
        Math.min(BACKOFF_MIN_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS),
      );
      this.retryAt.set(id, { at: now.getTime() + backoff, attempts });
      const error = describeTelegramError(cause);
      logger.error({ auctionId: id, attempts, retryInMs: backoff, error }, 'posting lot to group failed');
      if (!this.failureNotified.has(id)) {
        this.failureNotified.add(id);
        await this.d.notifier.dm(
          notifyIds,
          `⚠️ Couldn’t post lot ${label} to the group (${escapeHtml(error)}). ` +
            'Check that the bot is an admin there. I’ll keep retrying.',
        );
      }
      return false;
    }

    const finalised = await prisma.$transaction(async (tx) => {
      const r = await tx.auction.updateMany({
        where: { id, status: AuctionStatus.scheduled, publishedAt: now },
        data: {
          status: AuctionStatus.live,
          endsAt,
          chatId: BigInt(groupChatId),
          controlMessageId: posted.messageId,
          controlMessageFormat: posted.controlMessageFormat,
        },
      });
      if (r.count !== 1) return false;
      // Cache Telegram file_ids for media sent by URL.
      for (const [i, im] of a.images.entries()) {
        const media = posted.media[i];
        if (!im.fileId && media) await tx.auctionImage.update({ where: { id: im.id }, data: media });
      }
      return true;
    });

    if (!finalised) {
      // Cancelled (or otherwise changed) while we were posting — take the post down.
      await deleteMessagesQuietly(api, groupChatId, [...posted.photoMessageIds, posted.messageId]);
      logger.warn({ auctionId: id }, 'lot changed while posting; post removed');
      return false;
    }

    this.retryAt.delete(id);
    this.failureNotified.delete(id);
    logger.info({ auctionId: id, endsAt: endsAt.toISOString(), controlMessageId: posted.messageId }, 'lot published');
    const link = messageLink(groupChatId, posted.messageId);
    await this.d.notifier.dm(
      notifyIds,
      `🟢 Lot ${label} is live in the group — ends in ${formatRemaining(endsAt.getTime() - now.getTime())}.` +
        (link ? `\n${link}` : ''),
    );
    return true;
  }
}
