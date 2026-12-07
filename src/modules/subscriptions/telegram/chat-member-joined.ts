import type {ChatMember, ChatMemberUpdated} from 'grammy/types'

export const CHAT_MEMBER_JOINED_EVENT = 'chat_member_joined' as const

/** Whether the user is inside the chat. A restricted user can be in or out (`is_member`). */
function isInChat(member: ChatMember): boolean {
  switch (member.status) {
    case 'creator':
    case 'administrator':
    case 'member':
      return true
    case 'restricted':
      return member.is_member
    default:
      return false
  }
}

/**
 * A join is a transition from outside the chat to inside it. Mute, rights changes and
 * promote/demote keep the user inside, so they are not joins.
 */
export function isChatMemberJoin(update: ChatMemberUpdated): boolean {
  return !isInChat(update.old_chat_member) && isInChat(update.new_chat_member)
}

/**
 * Event properties for `chat_member_joined`. Privacy is the contract here: ids, flags, and the
 * invite link's label + creator id only. No names, usernames, chat title, or link URL — and the
 * caller sends it without person properties.
 */
export function chatMemberJoinedProperties(
  update: ChatMemberUpdated,
  deps: {botId: number; paidThroughBot: boolean},
): Record<string, unknown> {
  const {from, invite_link: invite} = update
  return {
    chat_id: update.chat.id,
    chat_type: update.chat.type,
    // The actor: "bot" when ZapGram approved after payment, otherwise the admin's Telegram id
    // (or the member's own id for a direct join).
    from: from.id === deps.botId || from.is_bot ? 'bot' : from.id,
    via_join_request: update.via_join_request ?? false,
    new_status: update.new_chat_member.status,
    paid_through_bot: deps.paidThroughBot,
    ...(invite?.name ? {invite_link_name: invite.name} : {}),
    ...(invite ? {invite_link_creator_id: invite.creator.id} : {}),
  }
}
