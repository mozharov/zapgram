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
    // "bot" only for this bot (payment approval). Other bots, including Telegram's
    // Group Anonymous Bot, keep their Telegram id so they are not attributed to ZapGram.
    from: from.id === deps.botId ? 'bot' : from.id,
    // Telegram sets via_join_request only for a direct request with no invite link.
    // A request created by a link is signaled on the link itself.
    via_join_request: Boolean(update.via_join_request) || Boolean(invite?.creates_join_request),
    new_status: update.new_chat_member.status,
    paid_through_bot: deps.paidThroughBot,
    ...(invite?.name ? {invite_link_name: invite.name} : {}),
    ...(invite ? {invite_link_creator_id: invite.creator.id} : {}),
  }
}
