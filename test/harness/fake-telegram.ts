/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';

export const TEST_BOT_INFO = {
  id: 999_000,
  is_bot: true,
  first_name: 'Auction Bot',
  username: 'test_auction_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as unknown as UserFromGetMe;

export interface FakeError {
  error_code: number;
  description: string;
  parameters?: { retry_after?: number };
}

export interface ApiCall {
  method: string;
  payload: any;
}

/**
 * Fake Bot API at the HTTP level (passed as grammY's `client.fetch`), so it also covers the
 * separate Api instances that @grammyjs/conversations creates inside a conversation —
 * `bot.api.config.use()` transformers are NOT copied into those. Nothing reaches Telegram.
 */
export class FakeTelegram {
  readonly calls: ApiCall[] = [];
  readonly pressedCallbackIds: string[] = [];
  private messageId = 1000;
  private updateId = 1;
  private cbId = 1;
  private _bot?: Bot<any>;

  get bot(): Bot<any> {
    if (!this._bot) throw new Error('call attach(bot) first');
    return this._bot;
  }

  attach(bot: Bot<any>) {
    this._bot = bot;
  }

  /**
   * Runs before a call is answered. Return an error to make the call fail like Telegram would,
   * e.g. `{ error_code: 403, description: 'Forbidden: bot is not a member of the supergroup chat' }`.
   */
  onCall?: (call: ApiCall) => Promise<FakeError | void> | FakeError | void;

  readonly fetch = (async (url: string | URL, init?: { body?: unknown }) => {
    const method = String(url).split('/').pop()!;
    if (typeof init?.body !== 'string' && init?.body !== undefined) {
      throw new Error(`FakeTelegram: non-JSON body for ${method} (file uploads aren't faked)`);
    }
    const payload = init?.body ? JSON.parse(init.body) : {};
    const call = { method, payload };
    this.calls.push(call);
    const err = await this.onCall?.(call);
    const body = err
      ? { ok: false, error_code: err.error_code, description: err.description, parameters: err.parameters }
      : { ok: true, result: this.result(method, payload) };
    return new Response(JSON.stringify(body), { status: err ? err.error_code : 200, headers: { 'content-type': 'application/json' } });
  }) as any;

  private fileSeq = 1;
  /** A file sent by URL gets a new file_id, like Telegram does; known file_ids are echoed. */
  private photoSizes(media: string) {
    const fileId = /^https?:/.test(media) ? `tg-file-${this.fileSeq++}` : media;
    return [
      { file_id: `${fileId}-s`, file_unique_id: `u-${fileId}-s`, width: 90, height: 90 },
      { file_id: fileId, file_unique_id: `u-${fileId}`, width: 1280, height: 960 },
    ];
  }

  /** A video sent by URL gets a reusable file_id, like Telegram does. */
  private video(media: string) {
    const fileId = /^https?:/.test(media) ? `tg-video-${this.fileSeq++}` : media;
    return { file_id: fileId, file_unique_id: `u-${fileId}`, width: 1280, height: 720, duration: 12 };
  }

  /** An animation sent by URL gets a reusable file_id, like Telegram does. */
  private animation(media: string) {
    const fileId = /^https?:/.test(media) ? `tg-animation-${this.fileSeq++}` : media;
    return { file_id: fileId, file_unique_id: `u-${fileId}`, width: 640, height: 640, duration: 3 };
  }

  private result(method: string, p: any): unknown {
    const msg = (extra: Record<string, unknown> = {}) => ({
      message_id: this.messageId++,
      date: Math.floor(Date.now() / 1000),
      chat: p.chat_id < 0 ? { id: p.chat_id, type: 'supergroup', title: 'Auctions' } : { id: p.chat_id, type: 'private' },
      ...extra,
    });
    switch (method) {
      case 'sendMessage':
        return msg({ text: p.text });
      case 'sendSticker':
        return msg({ sticker: { file_id: p.sticker } });
      case 'sendPhoto':
        return msg({ photo: this.photoSizes(p.photo) });
      case 'sendVideo':
        return msg({ video: this.video(p.video) });
      case 'sendAnimation':
        return msg({ animation: this.animation(p.animation), caption: p.caption });
      case 'editMessageMedia':
        return msg({ message_id: p.message_id, photo: this.photoSizes(p.media.media), caption: p.media.caption });
      case 'sendMediaGroup':
        return p.media.map((m: any) =>
          msg({
            ...(m.type === 'video' ? { video: this.video(m.media) } : { photo: this.photoSizes(m.media) }),
            media_group_id: 'mg',
          }),
        );
      case 'getChatMember':
        return { status: this.memberStatus.get(p.user_id) ?? 'member', user: { id: p.user_id, is_bot: false, first_name: 'U' } };
      case 'sendInvoice':
        return msg({ invoice: { title: p.title, currency: p.currency, total_amount: p.prices[0].amount } });
      case 'getChat':
        return { id: p.chat_id, type: 'supergroup', title: 'Auctions', invite_link: 'https://t.me/+invite' };
      case 'getStarTransactions':
        return { transactions: this.starTransactions.slice(p.offset ?? 0, (p.offset ?? 0) + (p.limit ?? 100)) };
      default:
        return true;
    }
  }

  /** The bot's Star transactions, oldest first. */
  readonly starTransactions: any[] = [];

  /** getChatMember answers: status per user id (default 'member'). */
  readonly memberStatus = new Map<number, string>();

  /** Calls of one method (optionally only to one chat). */
  callsTo(method: string, chatId?: number): ApiCall[] {
    return this.calls.filter((c) => c.method === method && (chatId === undefined || c.payload.chat_id === chatId));
  }

  /** Calls made since the last take(). */
  private cursor = 0;
  take(): ApiCall[] {
    const out = this.calls.slice(this.cursor);
    this.cursor = this.calls.length;
    return out;
  }

  /** Text of messages sent since the last take(). */
  takeTexts(): string[] {
    return this.take().filter((c) => c.method === 'sendMessage').map((c) => c.payload.text as string);
  }

  /** Callback presses that never got answerCallbackQuery — must always be empty. */
  unansweredCallbacks(): string[] {
    const answered = new Set(
      this.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.payload.callback_query_id),
    );
    return this.pressedCallbackIds.filter((id) => !answered.has(id));
  }

  user(id: number, firstName: string, username?: string) {
    const from = { id, is_bot: false, first_name: firstName, username };
    const chat = { id, type: 'private' as const, first_name: firstName, username };
    const send = (message: Record<string, unknown>) =>
      this.bot.handleUpdate({
        update_id: this.updateId++,
        message: { message_id: this.messageId++, date: Math.floor(Date.now() / 1000), chat, from, ...message },
      } as Update);

    return {
      id,
      /** A text message; `entities` is its formatting (bot commands are marked automatically). */
      text: (text: string, entities: Record<string, unknown>[] = []) => {
        const m = /^\/\w+/.exec(text);
        const all = [...(m ? [{ type: 'bot_command', offset: 0, length: m[0].length }] : []), ...entities];
        return send({ text, ...(all.length ? { entities: all } : {}) });
      },
      photo: (fileId: string, extra: Record<string, unknown> = {}) =>
        send({
          photo: [
            { file_id: `${fileId}-small`, file_unique_id: `u-${fileId}-s`, width: 90, height: 90 },
            { file_id: fileId, file_unique_id: `u-${fileId}`, width: 1280, height: 960 },
          ],
          ...extra,
        }),
      video: (fileId: string, extra: Record<string, unknown> = {}) =>
        send({
          video: {
            file_id: fileId,
            file_unique_id: `u-${fileId}`,
            width: 1280,
            height: 720,
            duration: 12,
            mime_type: 'video/mp4',
          },
          ...extra,
        }),
      animation: (fileId: string, extra: Record<string, unknown> = {}) =>
        send({
          animation: {
            file_id: fileId,
            file_unique_id: `u-${fileId}`,
            width: 640,
            height: 640,
            duration: 3,
            mime_type: 'image/gif',
          },
          ...extra,
        }),
      document: (mime: string) => send({ document: { file_id: 'doc-1', file_unique_id: 'u-doc-1', mime_type: mime } }),
      sticker: (fileId: string) =>
        send({
          sticker: {
            file_id: fileId, file_unique_id: `u-${fileId}`, type: 'regular', width: 512, height: 512,
            is_animated: true, is_video: false,
          },
        }),
      press: (data: string, messageId = 1) => {
        const id = `cb-${this.cbId++}`;
        this.pressedCallbackIds.push(id);
        return this.bot.handleUpdate({
          update_id: this.updateId++,
          callback_query: {
            id, from, chat_instance: `ci-${chat.id}`, data,
            message: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat, text: '…' },
          },
        } as Update);
      },
      /** Telegram asks whether a payment may go ahead. Returns the bot's answer. */
      preCheckout: async (payload: string, amount: number, currency = 'XTR') => {
        const id = `pcq-${this.updateId}`;
        await this.bot.handleUpdate({
          update_id: this.updateId++,
          pre_checkout_query: { id, from, currency, total_amount: amount, invoice_payload: payload },
        } as Update);
        return this.calls.find((c) => c.method === 'answerPreCheckoutQuery' && c.payload.pre_checkout_query_id === id)?.payload as
          { ok: boolean; error_message?: string } | undefined;
      },
      paid: (payload: string, amount: number, chargeId: string) =>
        send({
          successful_payment: {
            currency: 'XTR', total_amount: amount, invoice_payload: payload,
            telegram_payment_charge_id: chargeId, provider_payment_charge_id: '',
          },
        }),
      refunded: (payload: string, amount: number, chargeId: string) =>
        send({ refunded_payment: { currency: 'XTR', total_amount: amount, invoice_payload: payload, telegram_payment_charge_id: chargeId } }),
      /** A text message in a group; `entities` is its formatting (e.g. a mention). */
      textInGroup: (groupId: number, text: string, entities: Record<string, unknown>[] = []) =>
        this.bot.handleUpdate({
          update_id: this.updateId++,
          message: {
            message_id: this.messageId++, date: Math.floor(Date.now() / 1000), from,
            chat: { id: groupId, type: 'supergroup', title: 'Auctions' },
            text, ...(entities.length ? { entities } : {}),
          },
        } as Update),
      /** A service message in a group: this user joined (`join`) or left (`leave`). Returns its message_id. */
      memberEvent: async (groupId: number, kind: 'join' | 'leave') => {
        const message_id = this.messageId++;
        await this.bot.handleUpdate({
          update_id: this.updateId++,
          message: {
            message_id, date: Math.floor(Date.now() / 1000), from,
            chat: { id: groupId, type: 'supergroup', title: 'Auctions' },
            ...(kind === 'join' ? { new_chat_members: [from] } : { left_chat_member: from }),
          },
        } as Update);
        return message_id;
      },
      /** Press a button under a message in a group (e.g. Bid). Returns the callback answer. */
      pressInGroup: async (groupId: number, messageId: number, data: string) => {
        const id = `cb-${this.cbId++}`;
        this.pressedCallbackIds.push(id);
        await this.bot.handleUpdate({
          update_id: this.updateId++,
          callback_query: {
            id, from, chat_instance: `ci-${groupId}`, data,
            message: { message_id: messageId, date: Math.floor(Date.now() / 1000), chat: { id: groupId, type: 'supergroup', title: 'Auctions' }, text: '…' },
          },
        } as Update);
        const answer = this.calls.find((c) => c.method === 'answerCallbackQuery' && c.payload.callback_query_id === id);
        return answer?.payload as { text?: string; show_alert?: boolean; url?: string } | undefined;
      },
    };
  }
}
