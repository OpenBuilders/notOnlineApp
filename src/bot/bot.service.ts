import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { buildRuntime, Runtime } from '../runtime';
import { SpacesAuctionImageStorage } from '../storage/auction-image-storage';

export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'pre_checkout_query'] as const;

/** Owns the bot runtime and its Telegram connection (long polling or webhook). */
@Injectable()
export class BotService implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly runtime: Runtime;
  readonly mode: Env['BOT_MODE'];
  /** Resolves once getMe succeeded — background jobs wait for it before calling the API. */
  readonly ready: Promise<void>;
  private markReady!: () => void;

  constructor(
    private readonly cfg: ConfigService<Env, true>,
    prisma: PrismaService,
    @InjectPinoLogger('Bot') private readonly logger: PinoLogger,
  ) {
    this.mode = cfg.get('BOT_MODE', { infer: true });
    this.ready = new Promise((resolve) => (this.markReady = resolve));
    this.runtime = buildRuntime(prisma, {
      botToken: cfg.get('BOT_TOKEN', { infer: true }),
      groupChatId: cfg.get('GROUP_CHAT_ID', { infer: true }),
      adminIds: cfg.get('ADMIN_IDS', { infer: true }),
      depositStars: cfg.get('DEPOSIT_STARS', { infer: true }),
      starsPurchaseUrl: cfg.get('STARS_PURCHASE_URL', { infer: true }),
      logger: logger.logger,
      botConfig: { client: { apiRoot: cfg.get('TELEGRAM_API_ROOT', { infer: true }) } },
      createImageStorage: (api) =>
        new SpacesAuctionImageStorage(api, {
          botToken: cfg.get('BOT_TOKEN', { infer: true }),
          telegramApiRoot: cfg.get('TELEGRAM_API_ROOT', { infer: true }),
          accessKeyId: cfg.get('SPACES_ACCESS_KEY_ID', { infer: true }),
          secretAccessKey: cfg.get('SPACES_SECRET_ACCESS_KEY', { infer: true }),
          region: cfg.get('SPACES_REGION', { infer: true }),
          bucket: cfg.get('SPACES_BUCKET', { infer: true }),
          cdnBase: cfg.get('SPACES_CDN_BASE', { infer: true }),
        }),
    });
  }

  get bot() {
    return this.runtime.bot;
  }

  async onApplicationBootstrap() {
    try {
      await this.bot.init(); // getMe — fails fast on a bad token
    } catch (err) {
      const code = (err as { error_code?: number }).error_code;
      this.logger.fatal(
        { err },
        code === 401 ? 'BOT_TOKEN was rejected by Telegram (401). Get a token from @BotFather.' : 'bot init failed',
      );
      throw err;
    }
    this.logger.info({ username: this.bot.botInfo.username, mode: this.mode }, 'bot initialised');
    this.markReady();

    if (this.mode === 'webhook') {
      const url = this.cfg.get('WEBHOOK_URL', { infer: true })!;
      await this.bot.api.setWebhook(url, {
        secret_token: this.cfg.get('WEBHOOK_SECRET', { infer: true }),
        allowed_updates: [...ALLOWED_UPDATES],
      });
      this.logger.info({ url }, 'webhook registered');
      return;
    }

    // Long polling runs in the background; bot.start() resolves only when stopped.
    this.bot
      .start({
        allowed_updates: [...ALLOWED_UPDATES],
        onStart: () => this.logger.info('long polling started'),
      })
      .catch((err: unknown) => {
        this.logger.fatal({ err }, 'long polling crashed');
        process.exit(1);
      });
  }

  async onApplicationShutdown() {
    this.runtime.editQueue.stop();
    if (this.bot.isRunning()) await this.bot.stop();
  }
}
