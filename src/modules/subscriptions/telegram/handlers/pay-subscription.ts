import {NWCConnectionError} from '@core/errors/nwc-connection.js'
import {getSubscriptionPayment} from '@modules/subscriptions/payment-repository.js'
import {captureBotEvent} from '@telegram/analytics.js'
import {paySubscriptionRoute} from '@telegram/callback-data.js'
import type {BotContext} from '@telegram/context.js'
import {
  callbackMessageHasNoText,
  deleteCallbackMessageSafely,
} from '@telegram/helpers/callback-message.js'
import {deleteMessageSafely} from '@telegram/helpers/delete-message.js'
import type {CallbackQueryContext} from 'grammy'
import {getRuntime} from '../../../../runtime.js'

export const paySubscriptionCallback = async (ctx: CallbackQueryContext<BotContext>) => {
  const {paymentId, from} = paySubscriptionRoute.parse(ctx.match)
  const subscriptionPayment = await getSubscriptionPayment(paymentId)
  if (!subscriptionPayment) {
    // Renewal reminders are QR photos: editing them as text fails, so the notice goes out as a
    // new message and the photo is removed when Telegram still allows it.
    if (callbackMessageHasNoText(ctx)) {
      await ctx.reply(ctx.t('subscription-invoice.expired'))
      await deleteCallbackMessageSafely(ctx)
      return
    }
    return ctx.editMessageText(ctx.t('subscription-invoice.expired'))
  }

  if (from === 'wallet') await ctx.user.wallet.payInvoice(subscriptionPayment.paymentRequest)
  else if (!ctx.user.nwc) throw new NWCConnectionError()
  else await ctx.user.nwc.payInvoice(subscriptionPayment.paymentRequest)

  ctx.log.info(
    {
      paymentId: subscriptionPayment.id,
      paymentHash: subscriptionPayment.paymentHash,
      chatId: subscriptionPayment.chatId,
      sats: subscriptionPayment.price,
      source: from,
    },
    'Subscription invoice paid from balance',
  )

  captureBotEvent(
    getRuntime().posthog,
    'subscription_paid',
    {
      payment_method: from,
      amount_sats: subscriptionPayment.price,
      chat_id: subscriptionPayment.chatId,
      payment_id: subscriptionPayment.id,
    },
    {chatId: subscriptionPayment.chatId},
  )

  await deleteMessageSafely(ctx)
  return ctx.reply(ctx.t('subscription-invoice.paid-from-balance'))
}
