import { Controller, HttpCode, NotFoundException, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { webhookCallback } from 'grammy';
import { Env } from '../config/env';
import { BotService } from './bot.service';

type Handler = (req: unknown, res: unknown) => Promise<void>;

/** Telegram → POST /telegram/webhook (only when BOT_MODE=webhook). WEBHOOK_URL must point here. */
@Controller('telegram')
export class WebhookController {
  /**
   * Created only in webhook mode: grammY's webhookCallback() marks the bot as webhook-driven,
   * after which bot.start() (long polling) refuses to run.
   */
  private readonly handle?: Handler;

  constructor(botService: BotService, cfg: ConfigService<Env, true>) {
    if (botService.mode === 'webhook') {
      // Verifies the X-Telegram-Bot-Api-Secret-Token header against WEBHOOK_SECRET.
      this.handle = webhookCallback(botService.bot, 'express', {
        secretToken: cfg.get('WEBHOOK_SECRET', { infer: true }),
      }) as Handler;
    }
  }

  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: unknown, @Res() res: unknown) {
    if (!this.handle) throw new NotFoundException();
    await this.handle(req, res);
  }
}
