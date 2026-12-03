import type { Api, InlineKeyboard } from 'grammy';
import { describeTelegramError, isForbidden } from '../common/telegram-errors';
import type { BotLogger } from './bot.deps';

export type DmResult = 'ok' | 'forbidden' | 'failed';

/**
 * Private messages to admins/users. Never throws. A 403 (user blocked the bot / never started
 * it) is reported via `onForbidden` so the user's has_started_bot flag can be cleared.
 */
export class Notifier {
  constructor(
    private readonly api: Api,
    private readonly logger: BotLogger,
    private readonly onForbidden?: (telegramId: number) => Promise<unknown>,
  ) {}

  async dmOne(telegramId: number, html: string, opts: { keyboard?: InlineKeyboard } = {}): Promise<DmResult> {
    try {
      await this.api.sendMessage(telegramId, html, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: opts.keyboard,
      });
      return 'ok';
    } catch (err) {
      this.logger.warn({ telegramId, error: describeTelegramError(err) }, 'DM failed');
      if (isForbidden(err)) {
        await this.onForbidden?.(telegramId).catch(() => undefined);
        return 'forbidden';
      }
      return 'failed';
    }
  }

  async dm(telegramIds: number[], html: string): Promise<void> {
    for (const id of new Set(telegramIds)) await this.dmOne(id, html);
  }
}
