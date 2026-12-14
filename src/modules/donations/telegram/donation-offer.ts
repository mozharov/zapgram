import {DONATION_PERCENT_PRESETS} from '@core/money/donation.js'
import {captureBotEvent} from '@telegram/analytics.js'
import {donationOfferRoute} from '@telegram/callback-data.js'
import type {BotContext} from '@telegram/context.js'
import {ephemeralReceiverUserId} from '@telegram/helpers/identifiable-sender.js'
import {InlineKeyboard} from 'grammy'
import {getRuntime} from '../../../runtime.js'

/** The offered percents are the /donate presets without 0 (that one is "off"). */
export const DONATION_OFFER_PERCENTS = DONATION_PERCENT_PRESETS.filter(percent => percent > 0)

export function buildDonationOfferKeyboard(t: BotContext['t']) {
  const keyboard = new InlineKeyboard()
  for (const percent of DONATION_OFFER_PERCENTS) {
    keyboard.text(
      t('donation-offer.button-percent', {percent}),
      donationOfferRoute.build({percent}),
    )
  }
  return keyboard
    .row()
    .text(t('donation-offer.button-skip'), donationOfferRoute.build({percent: 'skip'}))
}

type OfferContext = BotContext & {chat: NonNullable<BotContext['chat']>}

/**
 * After a successful group /tip, once per user whose auto-% is off: a message only the sender
 * sees, with a percent to turn on or «Not now». Never throws and never reaches the group:
 * when Telegram refuses the ephemeral message (bot is not an admin, say), nothing is shown and the
 * offer stays available for a later tip.
 */
export async function offerDonationAfterTip(ctx: OfferContext): Promise<void> {
  const receiverUserId = ephemeralReceiverUserId(ctx)
  if (receiverUserId === undefined || ctx.user.donationPercent !== 0) return
  const {users, posthog} = getRuntime()

  try {
    if (!(await users.claimDonationOffer(ctx.user.id))) return
    const sent = await ctx
      .reply(ctx.t('donation-offer', {scope: ctx.user.donationScope}), {
        receiver_user_id: receiverUserId,
        reply_markup: buildDonationOfferKeyboard(ctx.t),
      })
      .catch((error: unknown) => {
        ctx.log.info({error}, 'Donation offer could not be delivered; keeping it for a later tip')
        return undefined
      })
    if (!sent || sent.ephemeral_message_id === undefined) {
      // Not delivered, or Telegram made it an ordinary message the whole group can read.
      if (sent) await ctx.api.deleteMessage(sent.chat.id, sent.message_id).catch(() => undefined)
      await users.releaseDonationOffer(ctx.user.id)
      return
    }
    ctx.log.info({chatId: ctx.chat.id}, 'Donation offer shown')
    captureBotEvent(
      posthog,
      'donation_offer_shown',
      {
        feature: 'donations',
        source: 'tip',
        offered_percents: DONATION_OFFER_PERCENTS,
      },
      {chatId: ctx.chat.id},
    )
  } catch (error) {
    ctx.log.warn({error}, 'Donation offer failed')
  }
}

/** A press on the offer: save the percent exactly like /donate does, or just close the offer. */
export async function donationOfferCallback(ctx: BotContext) {
  const data = ctx.callbackQuery?.data
  if (!data) return
  const {percent} = donationOfferRoute.parse(data)
  const {users, posthog} = getRuntime()
  const previous = ctx.user.donationPercent

  let toast: string
  if (percent === 'skip') {
    toast = ctx.t('donation-offer.skipped')
    ctx.log.info('Donation offer declined')
    captureBotEvent(posthog, 'donation_offer_answered', {
      feature: 'donations',
      answer: 'not_now',
      donation_percent: previous,
    })
  } else {
    if (!(DONATION_OFFER_PERCENTS as readonly number[]).includes(percent)) return
    const user = await users.update(ctx.user.id, {donationPercent: percent})
    toast = ctx.t('donation-offer.chosen', {percent})
    ctx.log.info({donationPercent: percent, previous}, 'Donation percent updated')
    captureBotEvent(posthog, 'donation_percent_set', {
      feature: 'donations',
      donation_percent: percent,
      previous_donation_percent: previous,
      donation_scope: user.donationScope,
      source: 'tip_offer',
      $set: {donation_percent: percent, donation_scope: user.donationScope},
    })
    captureBotEvent(posthog, 'donation_offer_answered', {
      feature: 'donations',
      answer: 'percent',
      donation_percent: percent,
    })
  }

  await ctx.answerCallbackQuery({text: toast})
  await closeOffer(ctx, toast)
}

/** Replace the offer with the short answer, or delete it when it cannot be edited. */
async function closeOffer(ctx: BotContext, text: string) {
  const message = ctx.callbackQuery?.message
  const ephemeralId = message?.ephemeral_message_id
  if (!message || ephemeralId === undefined || !ctx.from) return
  const chatId = message.chat.id
  await ctx.api
    .editEphemeralMessageText(chatId, ctx.from.id, ephemeralId, text, {
      // Telegram keeps the old keyboard when none is passed: drop the buttons explicitly.
      reply_markup: {inline_keyboard: []},
    })
    .catch(() =>
      ctx.api
        .deleteEphemeralMessage(chatId, ctx.from?.id ?? 0, ephemeralId)
        .catch((error: unknown) => ctx.log.debug({error}, 'Could not close the donation offer')),
    )
}
