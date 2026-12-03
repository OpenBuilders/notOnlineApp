import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { BotService } from '../bot/bot.service';

export const TICK_MS = 1_000;

/**
 * The one background loop: publish due lots → close expired lots → plan countdown edits →
 * drain the edit queue. Sequential ticks, never overlapping. All state lives in the DB, so a
 * restart resumes live auctions and closes the ones that expired while the app was down.
 */
@Injectable()
export class SchedulerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly botService: BotService,
    @InjectPinoLogger('Scheduler') private readonly logger: PinoLogger,
  ) {}

  onApplicationBootstrap() {
    void this.botService.ready.then(() => {
      this.logger.info({ tickMs: TICK_MS }, 'scheduler started');
      void this.loop();
    });
  }

  private async loop() {
    if (this.stopped) return;
    await this.botService.runtime.tick();
    if (!this.stopped) this.timer = setTimeout(() => void this.loop(), TICK_MS);
  }

  onApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
