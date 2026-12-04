import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { Env, validateEnv } from './config/env';
import { BotModule } from './bot/bot.module';
import { PrismaModule } from './prisma/prisma.module';
import { LiveModule } from './live/live.module';
import { HealthController } from './health.controller';
import { AuctionsController } from './auctions/auctions.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv, cache: true }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService<Env, true>) => ({
        pinoHttp: {
          level: cfg.get('LOG_LEVEL', { infer: true }),
          transport: cfg.get('LOG_PRETTY', { infer: true })
            ? { target: 'pino-pretty', options: { singleLine: true, translateTime: 'SYS:HH:MM:ss.l' } }
            : undefined,
          redact: ['req.headers.authorization', 'req.headers["x-telegram-bot-api-secret-token"]'],
          autoLogging: { ignore: (req) => req.url === '/health' },
        },
      }),
    }),
    PrismaModule,
    BotModule,
    LiveModule,
  ],
  controllers: [HealthController, AuctionsController],
})
export class AppModule {}
