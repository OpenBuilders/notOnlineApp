import 'dotenv/config';
import { PrismaService } from '../../src/prisma/prisma.service';

/** PrismaService pointed at the integration-test database. */
export function testPrisma(): PrismaService {
  const env: Record<string, unknown> = {
    DB_HOST: process.env.DB_HOST ?? 'localhost',
    DB_PORT: Number(process.env.DB_PORT ?? 3307),
    DB_USER: process.env.DB_USER ?? 'auction',
    DB_PASSWORD: process.env.DB_PASSWORD ?? 'auction',
    DB_NAME: process.env.DB_TEST_NAME ?? 'auction_test',
  };
  if (!String(env.DB_NAME).endsWith('_test')) throw new Error(`Refusing to run tests against ${env.DB_NAME}`);
  return new PrismaService({ get: (k: string) => env[k] } as never);
}

/**
 * Empty all tables. TRUNCATE skips the bid-immutability triggers (they guard UPDATE/DELETE),
 * which is exactly what we want in a throwaway test DB — and only there.
 */
export async function truncateAll(prisma: PrismaService) {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`SELECT DATABASE() AS db`;
  if (!db.endsWith('_test')) throw new Error(`Refusing to truncate ${db}`);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['deposit_events', 'deposits', 'bids', 'auction_images', 'auctions', 'users']) await tx.$executeRawUnsafe(`TRUNCATE TABLE \`${t}\``);
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
  });
}
