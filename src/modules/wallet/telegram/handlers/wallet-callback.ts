import {editMessageWithWallet, replyWithWallet} from '@modules/wallet/telegram/messages/wallet.js'
import type {BotContext} from '@telegram/context.js'
import {
  callbackMessageHasNoText,
  deleteCallbackMessageSafely,
} from '@telegram/helpers/callback-message.js'

export async function walletCallback(ctx: BotContext) {
  // A QR invoice photo can keep its "Open wallet" button after the invoice conversation ended
  // (or after a restart dropped it). Editing that photo as text fails, so the wallet goes out as
  // a new living menu and the photo is removed when Telegram still allows it.
  if (callbackMessageHasNoText(ctx)) {
    const sent = await replyWithWallet(ctx)
    const clickedId = ctx.callbackQuery?.message?.message_id
    // The photo may itself have been the tracked menu; adoption then already deleted it.
    if (clickedId !== undefined && sent?.message_id !== clickedId) {
      await deleteCallbackMessageSafely(ctx)
    }
    return sent
  }
  return editMessageWithWallet(ctx)
}
