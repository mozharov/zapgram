import {getChat} from '@modules/chats/repository.js'
import {getSubscriptionByUserAndChat} from '@modules/subscriptions/repository.js'
import {
  CHAT_MEMBER_JOINED_EVENT,
  chatMemberJoinedProperties,
  isChatMemberJoin,
} from '@modules/subscriptions/telegram/chat-member-joined.js'
import {captureBotEvent} from '@telegram/analytics.js'
import type {BaseContext} from '@telegram/context.js'
import type {ChatTypeContext} from 'grammy'
import type {ChatMemberUpdated} from 'grammy/types'
import {getRuntime} from '../../../../runtime.js'

type Context = ChatTypeContext<BaseContext, 'supergroup' | 'channel'> & {
  chatMember: ChatMemberUpdated
}

/**
 * Analytics only: records who let a member into a paid chat. It never grants or revokes access.
 *
 * Deliberately has no `attachUser` / `lnbitsWallet`: the actor is often the bot itself (which
 * `attachUser` rejects) or an admin who must not be provisioned as if they were the member.
 * `isBotRelevantUpdate` also stays false for `chat_member`, so the generic per-update event —
 * which carries the actor's name and username as person properties — is never emitted for it.
 */
export const chatMemberHandler = async (ctx: Context) => {
  const update = ctx.chatMember
  if (!isChatMemberJoin(update)) return
  const joined = update.new_chat_member.user
  if (joined.is_bot) return

  const chat = await getChat({id: update.chat.id})
  if (chat?.status !== 'active') {
    ctx.log.debug({paidAccess: chat?.status ?? 'unknown_chat'}, 'Chat member join ignored')
    return
  }

  // The joined user, not `ctx.from`: the actor is the bot or an admin.
  const subscription = await getSubscriptionByUserAndChat(joined.id, chat.id)
  const properties = chatMemberJoinedProperties(update, {
    botId: ctx.me.id,
    paidThroughBot: Boolean(subscription),
  })
  // Never log the invite link itself — only whether one was used.
  ctx.log.info(
    {
      joinedUserId: joined.id,
      chatId: chat.id,
      actor: properties.from,
      viaJoinRequest: properties.via_join_request,
      viaInviteLink: update.invite_link !== undefined,
      paidThroughBot: properties.paid_through_bot,
    },
    'Paid chat member joined',
  )
  captureBotEvent(getRuntime().posthog, CHAT_MEMBER_JOINED_EVENT, properties, {
    chatId: chat.id,
    distinctId: String(joined.id),
  })
}
