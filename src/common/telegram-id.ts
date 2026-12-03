/**
 * Telegram ids are BIGINT in MySQL (bigint in Prisma) but fit in 52 bits, so the bot
 * layer (grammY) works with plain numbers. Convert only at the DB boundary.
 */
export const toDbId = (id: number): bigint => BigInt(id);

export function fromDbId(id: bigint): number {
  const n = Number(id);
  if (!Number.isSafeInteger(n)) throw new Error(`Telegram id out of safe range: ${id}`);
  return n;
}
