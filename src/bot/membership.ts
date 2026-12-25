import type { Api } from 'grammy';

const MEMBER_STATUSES = new Set(['member', 'administrator', 'creator']);

export async function isGroupMember(api: Api, groupChatId: number, telegramId: number): Promise<boolean> {
  return MEMBER_STATUSES.has((await api.getChatMember(groupChatId, telegramId)).status);
}
