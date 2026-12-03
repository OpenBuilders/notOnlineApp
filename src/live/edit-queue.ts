import type { AuctionWithLeader } from '../auctions/auctions.service';
import { describeTelegramError, retryAfterSeconds } from '../common/telegram-errors';
import type { BotLogger } from '../bot/bot.deps';

export const EDIT_PRIORITY = { countdown: 0, bid: 1, final: 2 } as const;
export type EditPriority = (typeof EDIT_PRIORITY)[keyof typeof EDIT_PRIORITY];

/** Telegram allows ~20 messages/edits per minute per group; stay under it. */
export const EDITS_PER_MINUTE = 18;

export interface EditQueueDeps {
  load(auctionId: number): Promise<AuctionWithLeader | null>;
  editor: { refresh(a: AuctionWithLeader): Promise<void> };
  logger: BotLogger;
  now?: () => number;
  intervalMs?: number;
  /** true (default): drain automatically after enqueue and when the rate limit allows. */
  autoDrain?: boolean;
}

interface Pending {
  priority: EditPriority;
  seq: number;
}

interface ChatState {
  pending: Map<number, Pending>;
  nextAllowedAt: number;
}

/**
 * Central queue for control-message edits, one lane per chat.
 * - Rate limited per chat (≤ EDITS_PER_MINUTE).
 * - Coalescing: one pending entry per lot; the message is re-rendered from the DB at send
 *   time, so only the latest state is ever sent.
 * - Priority: final (closing) > bid > countdown; FIFO within a priority.
 * - 429: waits retry_after for that chat and keeps the entry.
 */
export class EditQueue {
  private readonly chats = new Map<number, ChatState>();
  private readonly lastEdited = new Map<number, number>();
  private readonly now: () => number;
  private readonly intervalMs: number;
  private seq = 0;
  private draining = false;
  private again = false;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly d: EditQueueDeps) {
    this.now = d.now ?? Date.now;
    this.intervalMs = d.intervalMs ?? Math.ceil(60_000 / EDITS_PER_MINUTE);
  }

  enqueue(chatId: number, auctionId: number, priority: EditPriority): void {
    let st = this.chats.get(chatId);
    if (!st) this.chats.set(chatId, (st = { pending: new Map(), nextAllowedAt: 0 }));
    const cur = st.pending.get(auctionId);
    if (!cur) st.pending.set(auctionId, { priority, seq: this.seq++ });
    else if (priority > cur.priority) cur.priority = priority;
    if (this.d.autoDrain !== false) void this.processDue();
  }

  /** When this lot's control message was last edited (ms), if ever in this process. */
  lastEditedAt(auctionId: number): number | undefined {
    return this.lastEdited.get(auctionId);
  }

  pendingCount(chatId?: number): number {
    if (chatId !== undefined) return this.chats.get(chatId)?.pending.size ?? 0;
    return [...this.chats.values()].reduce((n, s) => n + s.pending.size, 0);
  }

  /** Send every edit the rate limit currently allows (at most one per chat per interval). */
  async processDue(): Promise<number> {
    if (this.draining) {
      this.again = true;
      return 0;
    }
    this.draining = true;
    let sent = 0;
    try {
      do {
        this.again = false;
        for (const [chatId, st] of this.chats) {
          if (!st.pending.size || this.now() < st.nextAllowedAt) continue;
          const auctionId = this.pick(st);
          const item = st.pending.get(auctionId)!;
          st.pending.delete(auctionId);
          await this.editOne(chatId, st, auctionId, item);
          sent++;
        }
      } while (this.again);
    } finally {
      this.draining = false;
    }
    this.scheduleNext();
    return sent;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private pick(st: ChatState): number {
    let best: [number, Pending] | undefined;
    for (const e of st.pending) {
      if (!best || e[1].priority > best[1].priority || (e[1].priority === best[1].priority && e[1].seq < best[1].seq)) best = e;
    }
    return best![0];
  }

  private async editOne(chatId: number, st: ChatState, auctionId: number, item: Pending) {
    try {
      const a = await this.d.load(auctionId);
      if (a) await this.d.editor.refresh(a);
      this.lastEdited.set(auctionId, this.now());
      st.nextAllowedAt = this.now() + this.intervalMs;
    } catch (err) {
      const retryAfter = retryAfterSeconds(err);
      if (retryAfter !== undefined) {
        st.nextAllowedAt = this.now() + retryAfter * 1000;
        // Back in front of its priority class (a newer enqueue may have upgraded it meanwhile).
        const newer = st.pending.get(auctionId);
        st.pending.set(auctionId, { priority: Math.max(item.priority, newer?.priority ?? 0) as EditPriority, seq: item.seq });
        this.d.logger.warn({ chatId, auctionId, retryAfter }, 'edit rate-limited by Telegram (429)');
      } else {
        // e.g. message deleted from the group — don't retry in a hot loop.
        this.lastEdited.set(auctionId, this.now());
        st.nextAllowedAt = this.now() + this.intervalMs;
        this.d.logger.error({ chatId, auctionId, error: describeTelegramError(err) }, 'control message edit failed');
      }
    }
  }

  private scheduleNext() {
    if (this.d.autoDrain === false || this.stopped) return;
    clearTimeout(this.timer);
    const waits = [...this.chats.values()].filter((s) => s.pending.size).map((s) => s.nextAllowedAt - this.now());
    if (!waits.length) return;
    this.timer = setTimeout(() => void this.processDue(), Math.max(0, Math.min(...waits)));
    this.timer.unref?.();
  }
}
