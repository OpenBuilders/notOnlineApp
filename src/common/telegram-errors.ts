import { GrammyError, HttpError } from 'grammy';

export function isNotModified(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 400 && /message is not modified/i.test(err.description);
}

/** Seconds Telegram asks us to wait (429), if any. */
export function retryAfterSeconds(err: unknown): number | undefined {
  return err instanceof GrammyError ? err.parameters?.retry_after : undefined;
}

export function describeTelegramError(err: unknown): string {
  if (err instanceof GrammyError) return `${err.error_code}: ${err.description}`;
  if (err instanceof HttpError) return `network error: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** Private messages to users who blocked the bot / never started it fail with 403. */
export function isForbidden(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 403;
}
