import type { PrismaService } from '../../src/prisma/prisma.service';
import { buildRuntime } from '../../src/runtime';
import { FakeTelegram, TEST_BOT_INFO } from './fake-telegram';

export const GROUP = -1001234567890;
export const ADMIN_ID = 111_111;
export const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** The real runtime (same wiring as the app) on a fake Telegram, with a controllable clock. */
export function testRuntime(prisma: PrismaService, opts: { adminIds?: number[]; now?: () => Date } = {}) {
  const tg = new FakeTelegram();
  const rt = buildRuntime(prisma, {
    botToken: '123:TEST',
    groupChatId: GROUP,
    adminIds: opts.adminIds ?? [ADMIN_ID],
    logger: silent,
    botConfig: { botInfo: TEST_BOT_INFO, client: { fetch: tg.fetch } },
    now: opts.now,
    autoDrain: false,
  });
  tg.attach(rt.bot);
  return { tg, rt };
}
