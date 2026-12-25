import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const idList = z
  .string()
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .map(Number),
  )
  .refine((ids) => ids.length > 0 && ids.every(Number.isSafeInteger), {
    message: 'must be a comma-separated list of numeric Telegram user ids',
  });

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),

    BOT_TOKEN: z.string().regex(/^\d+:[\w-]+$/, 'looks invalid'),
    GROUP_CHAT_ID: z.coerce.number().int(),
    ADMIN_IDS: idList,
    BOT_MODE: z.enum(['polling', 'webhook']).default('polling'),
    WEBHOOK_URL: z.url().optional().or(z.literal('').transform(() => undefined)),
    WEBHOOK_SECRET: z.string().optional().transform((v) => v || undefined),
    /** Optional: a self-hosted Bot API server (or a local fake for smoke tests). */
    TELEGRAM_API_ROOT: z.url().optional().or(z.literal('').transform(() => undefined)),

    /** Price of a new bidding deposit in Telegram Stars. */
    DEPOSIT_STARS: z.coerce.number().int().positive(),
    /** Where users can buy Stars. */
    STARS_PURCHASE_URL: z.url().default('https://split.tg/cultofnot'),

    SPACES_ACCESS_KEY_ID: z.string().min(1),
    SPACES_SECRET_ACCESS_KEY: z.string().min(1),
    SPACES_REGION: z.string().min(1),
    SPACES_BUCKET: z.string().min(1),
    SPACES_CDN_BASE: z.url(),

    DB_HOST: z.string().default('localhost'),
    DB_PORT: z.coerce.number().int().positive().default(3306),
    DB_USER: z.string(),
    DB_PASSWORD: z.string(),
    DB_NAME: z.string(),

    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
    LOG_PRETTY: bool.default(false),
  })
  .refine((e) => e.BOT_MODE !== 'webhook' || !!e.WEBHOOK_URL, {
    message: 'WEBHOOK_URL is required when BOT_MODE=webhook',
    path: ['WEBHOOK_URL'],
  })
  .refine((e) => e.BOT_MODE !== 'webhook' || /^[A-Za-z0-9_-]{16,256}$/.test(e.WEBHOOK_SECRET ?? ''), {
    message: 'WEBHOOK_SECRET (16–256 chars of A-Z a-z 0-9 _ -) is required when BOT_MODE=webhook',
    path: ['WEBHOOK_SECRET'],
  });

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const res = envSchema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${msg}`);
  }
  return res.data;
}
