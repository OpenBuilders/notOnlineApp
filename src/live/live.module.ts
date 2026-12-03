import { Module } from '@nestjs/common';
import { BotModule } from '../bot/bot.module';
import { SchedulerService } from './scheduler.service';

@Module({ imports: [BotModule], providers: [SchedulerService] })
export class LiveModule {}
