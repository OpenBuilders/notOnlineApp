import type { Composer } from 'grammy';
import { escapeHtml } from '../common/html';
import { parseUserQuery } from '../domain/parsers';
import { DepositChange, DepositTransitionError } from '../deposits/deposit.service';
import type { Deposit, DepositStatus, User } from '../generated/prisma/client';
import type { PrivateContext } from './bot.context';
import type { BotDeps } from './bot.deps';

export const DEPOSIT_ADMIN_COMMANDS = ['deposits', 'refund', 'refund_retry', 'forfeit'];
/** Keeps replies under Telegram's 4096 characters. */
const MAX_ROWS = 15;

const html = { parse_mode: 'HTML' as const, link_preview_options: { is_disabled: true } };
const shortId = (id: string) => `<code>${id.slice(0, 8)}</code>`;
const date = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');
const clip = (s: string) => escapeHtml(s.length > 150 ? `${s.slice(0, 149)}…` : s);
const who = (u: User) => `${u.username ? `@${escapeHtml(u.username)}` : escapeHtml(u.firstName)} (${u.telegramId})`;
const more = (total: number) => (total > MAX_ROWS ? [`…and ${total - MAX_ROWS} more`] : []);

export function registerDepositAdminHandlers(admin: Composer<PrivateContext>, deps: BotDeps): void {
  admin.command('deposits', async (ctx) => {
    const query = ctx.match.trim();
    if (!query) return ctx.reply(await summary(deps), html);
    const q = parseUserQuery(query);
    if (!q.ok) return ctx.reply(q.error);
    const users = await deps.users.find(q.value);
    if (!users.length) {
      return ctx.reply(
        'username' in q.value
          ? `No user @${q.value.username}. They may have changed their username, try their Telegram ID.`
          : `No user with ID ${q.value.telegramId}.`,
      );
    }
    if (users.length > 1) {
      const list = users.map((u) => `• <code>${u.telegramId}</code> · ${escapeHtml(u.firstName)}`);
      return ctx.reply(['Several users have had this username. Try again with an ID:', ...list].join('\n'), html);
    }
    return ctx.reply(history(users[0], await deps.deposits.history(users[0].telegramId)), html);
  });

  const change = (command: string, from: DepositStatus, to: DepositChange, done: string) =>
    admin.command(command, async (ctx) => {
      const found = await deps.deposits.findByIdPrefix(ctx.match.trim());
      if (found === 'invalid') return ctx.reply(`Usage: /${command} <deposit id>`);
      if (found === 'ambiguous') return ctx.reply('Several deposits start with that. Send the full ID.');
      if (!found) return ctx.reply('Deposit not found.');
      if (found.status !== from) return ctx.reply(`Deposit ${shortId(found.id)} is ${found.status}, not ${from}.`, html);
      try {
        await deps.deposits.transition(found.id, to, { actor: `admin:${ctx.from!.id}`, reason: `/${command}` });
      } catch (err) {
        if (!(err instanceof DepositTransitionError)) throw err;
        if (err.reason === 'backing_lead') {
          return ctx.reply(`Deposit ${shortId(found.id)} is backing a lead. Wait until that auction ends, or cancel the lot.`, html);
        }
        return ctx.reply(`Deposit ${shortId(found.id)} has just changed (${err.from}). Nothing was done.`, html);
      }
      deps.logger.info({ depositId: found.id, adminId: ctx.from!.id, command }, 'deposit changed by admin');
      return ctx.reply(`Deposit ${shortId(found.id)} (${found.amountStars} ⭐): ${done}`, html);
    });

  change('refund', 'unmatched', { to: 'refund_pending' }, 'refund started.');
  change('refund_retry', 'refund_failed', { to: 'refund_pending' }, 'trying the refund again.');
  change('forfeit', 'active', { to: 'forfeited' }, 'forfeited.');
}

async function summary(deps: BotDeps): Promise<string> {
  const s = await deps.deposits.summary(MAX_ROWS);
  const lines = ['<b>Deposits</b>', ...(s.byStatus.length ? s.byStatus.map((r) => `${r.status}: ${r.count} · ${r.stars} ⭐`) : ['None yet.'])];
  if (s.backing.length) {
    lines.push('', '<b>Backing a lead</b>');
    for (const d of s.backing) lines.push(`${who(d.user)} → #${d.backingAuctionId} ${clip(d.backingAuction!.title)}`);
  }
  if (s.failed.length) {
    lines.push('', '<b>Failed refunds</b> (/refund_retry)');
    for (const d of s.failed) lines.push(`${shortId(d.id)} · ${d.amountStars} ⭐ · ${who(d.user)} · ${clip(d.refundError ?? '')}`);
  }
  if (s.unmatched.length) {
    lines.push('', '<b>Unmatched payments</b> (/refund)');
    for (const d of s.unmatched) lines.push(`${shortId(d.id)} · ${d.amountStars} ⭐ · ${who(d.user)}`);
  }
  return lines.join('\n');
}

function history(u: User, deposits: (Deposit & { wonAuctions: { id: number }[] })[]): string {
  const lines = [`${u.username ? `@${escapeHtml(u.username)} · ` : ''}ID <code>${u.telegramId}</code> · ${escapeHtml(u.firstName)}`];
  if (!deposits.length) lines.push('', 'No deposits.');
  for (const d of deposits.slice(0, MAX_ROWS)) {
    lines.push('', `${shortId(d.id)} · ${d.amountStars} ⭐ · <b>${d.status}</b>`);
    const dates = [
      `created ${date(d.createdAt)}`,
      d.paidAt && `paid ${date(d.paidAt)}`,
      d.refundedAt && `refunded ${date(d.refundedAt)}`,
    ];
    lines.push(dates.filter(Boolean).join(' · '));
    if (d.backingAuctionId !== null) lines.push(`backing lot #${d.backingAuctionId}`);
    if (d.status === 'active' && d.wonAuctions.length) lines.push(`won, not sold yet: ${d.wonAuctions.map((a) => `lot #${a.id}`).join(', ')}`);
    if (d.refundError) lines.push(`refund error: ${clip(d.refundError)}`);
  }
  return [...lines, ...more(deposits.length)].join('\n');
}
