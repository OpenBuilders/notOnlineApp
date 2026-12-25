import { PrismaService } from '../prisma/prisma.service';

export interface TelegramUserLike {
  id: number;
  username?: string;
  first_name: string;
}

export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Create or refresh the user from a Telegram `from`. Any private update means the user has
   * a chat with the bot, so `hasStartedBot` defaults to true there.
   */
  async upsertFromTelegram(from: TelegramUserLike, opts: { hasStartedBot?: boolean } = {}) {
    const profile = { username: from.username?.slice(0, 32) ?? null, firstName: from.first_name.slice(0, 64) };
    const started = opts.hasStartedBot === undefined ? {} : { hasStartedBot: opts.hasStartedBot };
    const upsert = () =>
      this.prisma.user.upsert({
        where: { telegramId: BigInt(from.id) },
        create: { telegramId: BigInt(from.id), ...profile, ...started },
        update: { ...profile, ...started },
      });
    try {
      return await upsert();
    } catch (err) {
      // Two first-ever updates from the same user at once (e.g. a double-tap on Bid) can both
      // try to INSERT; the loser retries and takes the UPDATE path.
      if ((err as { code?: string }).code === 'P2002') return upsert();
      throw err;
    }
  }

  /** By Telegram id or lower-case username. A username can match several users if some rows are stale. */
  find(q: { telegramId: number } | { username: string }) {
    const where = 'username' in q ? { usernameLower: q.username } : { telegramId: BigInt(q.telegramId) };
    return this.prisma.user.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 10 });
  }

  setHasStartedBot(telegramId: number, value: boolean) {
    return this.prisma.user.updateMany({ where: { telegramId: BigInt(telegramId) }, data: { hasStartedBot: value } });
  }
}
