/** A deadlock: P2034 from the query builder, but P2010 with MySQL code 1213 from a raw SELECT … FOR UPDATE. */
export function isDeadlock(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === 'P2034' || (e?.code === 'P2010' && /\b1213\b|TransactionWriteConflict|deadlock/i.test(e.message ?? ''));
}

/** Runs a transaction again if MySQL picked it as the deadlock victim (it was rolled back completely). */
export async function withDeadlockRetry<T>(run: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (!isDeadlock(err) || attempt >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
    }
  }
}
