import {API_CONSTANTS, type Bot, type Context} from 'grammy'
import type {Update} from 'grammy/types'

type UpdateType = Exclude<keyof Update, 'update_id'>

/**
 * Passing `allowed_updates` replaces Telegram's default set, so the defaults are spelled out
 * from grammY's `API_CONSTANTS.DEFAULT_UPDATE_TYPES` (it follows the Bot API) — never a hand-kept copy that
 * would silently drop a type when Telegram adds one.
 *
 * `chat_member` is the only addition: it is opt-in and tells us who let a member into a paid chat.
 * `message_reaction` / `message_reaction_count` stay off — noisy and nothing handles them.
 */
export const WEBHOOK_ALLOWED_UPDATES: readonly UpdateType[] = [
  ...API_CONSTANTS.DEFAULT_UPDATE_TYPES,
  'chat_member',
]

export async function setWebhook(
  bot: Pick<Bot<Context>, 'api'>,
  url: string,
  secret: string,
): Promise<void> {
  await bot.api.setWebhook(`${url}/bot`, {
    secret_token: secret,
    allowed_updates: WEBHOOK_ALLOWED_UPDATES,
  })
}

export async function deleteWebhook(bot: Bot<Context>): Promise<void> {
  await bot.api.deleteWebhook()
}
