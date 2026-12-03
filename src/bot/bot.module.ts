import { Module } from '@nestjs/common';
import { BotService } from './bot.service';
import { WebhookController } from './webhook.controller';

@Module({
  providers: [BotService],
  controllers: [WebhookController],
  exports: [BotService],
})
export class BotModule {}
