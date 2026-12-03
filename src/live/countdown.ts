import { AuctionStatus } from '../generated/prisma/client';
import { fromDbId } from '../common/telegram-id';
import type { PrismaService } from '../prisma/prisma.service';
import { EDIT_PRIORITY, EditQueue } from './edit-queue';

/** Countdown edit cadence: every 60s; in the last minute every 10s; last 15s every 5s. */
export function countdownCadenceMs(remainingMs: number): number {
  if (remainingMs > 60_000) return 60_000;
  if (remainingMs > 15_000) return 10_000;
  return 5_000;
}

/**
 * Decides which live lots need a countdown refresh and hands them to the edit queue.
 * State comes from the DB (ends_at), so a restart simply resumes.
 */
export class CountdownPlanner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: Pick<EditQueue, 'enqueue' | 'lastEditedAt'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async runOnce(): Promise<number> {
    const now = this.now();
    const live = await this.prisma.auction.findMany({
      where: { status: AuctionStatus.live, endsAt: { gt: now }, chatId: { not: null }, controlMessageId: { not: null } },
      select: { id: true, chatId: true, endsAt: true },
    });
    let n = 0;
    for (const a of live) {
      const last = this.queue.lastEditedAt(a.id);
      const cadence = countdownCadenceMs(a.endsAt!.getTime() - now.getTime());
      if (last === undefined || now.getTime() - last >= cadence) {
        this.queue.enqueue(fromDbId(a.chatId!), a.id, EDIT_PRIORITY.countdown);
        n++;
      }
    }
    return n;
  }
}
