import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { Env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(cfg: ConfigService<Env, true>) {
    super({
      adapter: new PrismaMariaDb({
        host: cfg.get('DB_HOST', { infer: true }),
        port: cfg.get('DB_PORT', { infer: true }),
        user: cfg.get('DB_USER', { infer: true }),
        password: cfg.get('DB_PASSWORD', { infer: true }),
        database: cfg.get('DB_NAME', { infer: true }),
        connectionLimit: 10,
      }),
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
