import type {BotContext} from '@telegram/context.js'

/**
 * The message a callback button sits on cannot be repainted with `editMessageText`: it is a photo
 * or another media message (a QR invoice, a renewal reminder), which carries a caption at most.
 * Telegram answers such an edit with 400 "there is no text in the message to edit".
 *
 * Rich messages have no `text` either, but they are edited with `editMessageText`, so they count
 * as text here.
 */
export function callbackMessageHasNoText(ctx: BotContext): boolean {
  const message = ctx.callbackQuery?.message
  if (!message || !('message_id' in message)) return false
  if ('rich_message' in message && message.rich_message !== undefined) return false
  if (typeof message.text === 'string') return false
  return (
    message.photo !== undefined ||
    message.caption !== undefined ||
    message.document !== undefined ||
    message.video !== undefined ||
    message.animation !== undefined
  )
}

/**
 * Best-effort delete of the message a callback button was pressed on, once its replacement has
 * been sent. Telegram refuses to delete messages older than 48 hours; that refusal, or a message
 * that is already gone, is not an error.
 */
export async function deleteCallbackMessageSafely(ctx: BotContext): Promise<void> {
  const message = ctx.callbackQuery?.message
  if (!message || !('message_id' in message)) return
  await ctx.api.deleteMessage(message.chat.id, message.message_id).catch((error: unknown) => {
    ctx.log.debug({error, messageId: message.message_id}, 'Could not delete the clicked message')
  })
}
