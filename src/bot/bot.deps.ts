import type { AuctionsService, AuctionWithLeader } from '../auctions/auctions.service';
import type { BidService } from '../bidding/bid.service';
import type { DepositNotices } from '../deposits/deposit.notices';
import type { DepositService } from '../deposits/deposit.service';
import type { DepositWorker } from '../deposits/deposit.worker';
import type { PaymentsService } from '../deposits/payments.service';
import type { EditPriority } from '../live/edit-queue';
import type { UsersService } from '../users/users.service';
import type { Notifier } from './notifier';

export interface BotLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** Everything the bot handlers need — plain object so tests can wire the bot without Nest. */
export interface BotDeps {
  adminIds: number[];
  groupChatId: number;
  users: UsersService;
  auctions: AuctionsService;
  bids: Pick<BidService, 'placeBid'>;
  /** Immediate re-render of a control message (admin actions). */
  controlMessages: { refresh(a: AuctionWithLeader): Promise<void> };
  /** Rate-limited, coalescing control-message edits (bids, countdown, closing). */
  editQueue: { enqueue(chatId: number, auctionId: number, priority: EditPriority): void };
  notifier: Notifier;
  deposits: DepositService;
  payments: PaymentsService;
  depositWorker: Pick<DepositWorker, 'applyRefund'>;
  notices: DepositNotices;
  /** Price of a new deposit. */
  depositStars: number;
  starsPurchaseUrl: string;
  /** Deep link that opens the bot at the deposit. */
  joinUrl: () => string;
  now: () => Date;
  logger: BotLogger;
}
