import type { Conversation, ConversationFlavor } from '@grammyjs/conversations';
import type { ChatTypeContext, Context } from 'grammy';

/** Context for regular handlers (has ctx.conversation controls). */
export type BotContext = ConversationFlavor<Context>;
export type PrivateContext = ChatTypeContext<BotContext, 'private'>;
/** Context inside a conversation (plain — no conversation controls). */
export type WizardContext = Context;
export type WizardConversation = Conversation<BotContext, WizardContext>;
