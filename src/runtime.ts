import { Bot, BotConfig } from 'grammy';
import { AuctionsService } from './auctions/auctions.service';
import { BidService } from './bidding/bid.service';
import type { BotContext } from './bot/bot.context';
import type { BotLogger } from './bot/bot.deps';
import { registerHandlers } from './bot/bot.handlers';
import { Notifier } from './bot/notifier';
import { Closer } from './live/closer';
import { CountdownPlanner } from './live/countdown';
import { EditQueue } from './live/edit-queue';
import { DepositNotices } from './deposits/deposit.notices';
import { DepositService } from './deposits/deposit.service';
import { DepositWorker } from './deposits/deposit.worker';
import { PaymentsService } from './deposits/payments.service';
import type { PrismaService } from './prisma/prisma.service';
import { ControlMessageEditor } from './publishing/control-message.editor';
import { Publisher } from './publishing/publisher';
import { UsersService } from './users/users.service';
import type { AuctionImageStorage } from './storage/auction-image-storage';

export interface RuntimeOptions {
  botToken: string;
  groupChatId: number;
  adminIds: number[];
  depositStars: number;
  starsPurchaseUrl: string;
  logger: BotLogger;
  /** grammY options — tests pass botInfo + a fake `client.fetch`. */
  botConfig?: BotConfig<BotContext>;
  now?: () => Date;
  /** Edit queue drains itself (true in the app; tests drive it via tick()). */
  autoDrain?: boolean;
  /** Creates a storage adapter after the bot API is available. */
  createImageStorage: (api: Bot<BotContext>['api']) => AuctionImageStorage;
}

export type Runtime = ReturnType<typeof buildRuntime>;

/**
 * Wires the whole bot: handlers, bidding, publishing, countdown, closing.
 * One composition root for the Nest app and the integration tests.
 *
 * NB: @grammyjs/conversations builds its own Api per conversation from token + client
 * options, so bot.api.config.use() transformers do NOT apply inside the /new wizard.
 * Anything that must apply everywhere belongs in `client` options or at the call site.
 */
export function buildRuntime(prisma: PrismaService, o: RuntimeOptions) {
  const now = o.now ?? (() => new Date());
  const { logger, groupChatId, adminIds, depositStars, starsPurchaseUrl } = o;

  const bot = new Bot<BotContext>(o.botToken, o.botConfig);
  const users = new UsersService(prisma);
  const auctions = new AuctionsService(prisma, o.createImageStorage(bot.api));
  const notifier = new Notifier(bot.api, logger, (telegramId) => users.setHasStartedBot(telegramId, false));
  /** Read lazily: the username is known once the bot is initialised. */
  const joinUrl = () => `https://t.me/${bot.botInfo.username}?start=join`;
  const controlMessages = new ControlMessageEditor(bot.api, now, joinUrl);
  const editQueue = new EditQueue({
    load: (id) => auctions.findById(id),
    editor: controlMessages,
    logger,
    now: () => now().getTime(),
    autoDrain: o.autoDrain ?? true,
  });
  const bids = new BidService(prisma, users, now);

  const deposits = new DepositService(prisma, now);
  const payments = new PaymentsService(prisma, users, deposits, now);
  const notices = new DepositNotices({ api: bot.api, notifier, auctions, queue: editQueue, groupChatId, adminIds, logger });
  const depositWorker = new DepositWorker({ prisma, api: bot.api, deposits, payments, notices, logger, now });

  registerHandlers(bot, {
    adminIds, groupChatId, users, auctions, bids, controlMessages, editQueue, notifier, logger,
    deposits, payments, notices, depositWorker, depositStars, starsPurchaseUrl, joinUrl, now,
  });

  const publisher = new Publisher({ prisma, api: bot.api, notifier, groupChatId, adminIds, logger, joinUrl, now });
  const closer = new Closer({ prisma, api: bot.api, queue: editQueue, notifier, adminIds, logger, now });
  const countdown = new CountdownPlanner(prisma, editQueue, now);

  /** One scheduler pass. Each stage is isolated so one failure doesn't stop the others. */
  async function tick(): Promise<void> {
    for (const [stage, run] of [
      ['publish', () => publisher.runOnce()],
      ['close', () => closer.runOnce()],
      ['expire deposits', () => depositWorker.expirePending()],
      ['refunds', () => depositWorker.processRefunds()],
      ['countdown', () => countdown.runOnce()],
      ['edits', () => editQueue.processDue()],
      ['stars ledger', () => depositWorker.syncLedger()],
    ] as const) {
      try {
        await run();
      } catch (err) {
        logger.error({ stage, err }, 'scheduler stage failed');
      }
    }
  }

  return { bot, deposits, payments, depositWorker, users, auctions, notifier, controlMessages, editQueue, bids, publisher, closer, countdown, tick };
}
