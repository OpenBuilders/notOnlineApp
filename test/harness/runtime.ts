import type { PrismaService } from '../../src/prisma/prisma.service';
import { buildRuntime, type Runtime } from '../../src/runtime';
import type { AuctionImageStorage } from '../../src/storage/auction-image-storage';
import { FakeTelegram, TEST_BOT_INFO } from './fake-telegram';

export const GROUP = -1001234567890;
export const ADMIN_ID = 111_111;
export const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

const fakeImageStorage: AuctionImageStorage = {
  async upload(auctionId, position, media) {
    const extension = media.mediaType === 'video' ? 'mp4' : media.mediaType === 'animation' ? 'gif' : 'jpg';
    const key = `test/auction/${auctionId}/${position}.${extension}`;
    return { key, sourceUrl: `https://images.example/spaces/${key}` };
  },
  async delete() {},
};

/** The real runtime (same wiring as the app) on a fake Telegram, with a controllable clock. */
export function testRuntime(
  prisma: PrismaService,
  opts: { adminIds?: number[]; now?: () => Date; imageStorage?: AuctionImageStorage } = {},
) {
  const tg = new FakeTelegram();
  const rt = buildRuntime(prisma, {
    botToken: '123:TEST',
    groupChatId: GROUP,
    adminIds: opts.adminIds ?? [ADMIN_ID],
    depositStars: 100,
    starsPurchaseUrl: 'https://split.tg/cultofnot',
    logger: silent,
    botConfig: { botInfo: TEST_BOT_INFO, client: { fetch: tg.fetch } },
    now: opts.now,
    autoDrain: false,
    createImageStorage: () => opts.imageStorage ?? fakeImageStorage,
  });
  tg.attach(rt.bot);
  return { tg, rt };
}

/** Gives a user a paid deposit, unless they already have one. */
export async function giveDeposit(rt: Runtime, telegramId: number) {
  await rt.users.upsertFromTelegram({ id: telegramId, first_name: `U${telegramId}` });
  const d = await rt.deposits.getOrCreateOpen(telegramId, 100);
  if (d.status === 'active') return d;
  return rt.deposits.transition(d.id, { to: 'active', telegramPaymentChargeId: `charge-${d.id}` }, { actor: 'system', reason: 'test' });
}
