import {attachErrorAnalytics} from '@core/errors/app-error.js'
import {NoRecipientError} from '@core/errors/no-recipient.js'
import {ToBotError} from '@core/errors/to-bot.js'
import {ToYourselfError} from '@core/errors/to-yourself.js'
import {UserDoesNotHaveWalletError} from '@core/errors/user-does-not-have-wallet.js'
import type {Filter} from '@grammyjs/conversations/out/deps.node.js'
import type {User} from '@infra/db/types.js'
import {offerDonationAfterTip} from '@modules/donations/telegram/donation-offer.js'
import {notifySatsReceived} from '@modules/tipping/notify-sats-received.js'
import {createStepTimer, type StepTimer} from '@modules/tipping/step-timer.js'
import {startEphemeralHint} from '@modules/tipping/telegram/progress-hint.js'
import {matchTipRequest, type TipRequest} from '@modules/tipping/telegram/tip-match.js'
import {internalTransfer} from '@modules/tipping/transfer.service.js'
import {getOrCreateUser, getUserByUsername} from '@modules/users/repository.js'
import {getUserWallet} from '@modules/wallet/user-wallet.service.js'
import {captureBotEvent} from '@telegram/analytics.js'
import type {BotContext} from '@telegram/context.js'
import {getUserFromChatCreator} from '@telegram/helpers/chat-creator.js'
import {deleteMessageSafely} from '@telegram/helpers/delete-message.js'
import {replyOnlyToSenderOrDm} from '@telegram/helpers/ephemeral-message.js'
import type {ChatTypeContext} from 'grammy'
import {getRuntime} from '../../../runtime.js'

export const TIP_COMMAND_MAX_AGE_SECONDS = 120

type Context = ChatTypeContext<Filter<BotContext, ':text' | ':caption'>, 'group' | 'supergroup'>

/** The text the trigger was matched against — same source grammY's own `hears` reads. */
export function tipText(ctx: Filter<BotContext, ':text' | ':caption'>): string {
  return ctx.msg.text ?? ctx.msg.caption ?? ''
}

type ResolvedTipRecipient = {
  user: User
  /** Tip was addressed to this bot and routed to the first ADMIN_TELEGRAM_IDS wallet. */
  viaPlatformBot: boolean
  attemptedRecipientId?: number
  attemptedRecipientUsername?: string | null
}

export const tipInvalidCommand = async (ctx: Context) => {
  await deleteMessageSafely(ctx)
  return replyOnlyToSenderOrDm(ctx, ctx.t('tip.invalid-command'))
}

export const tipCommand = async (ctx: Context) => {
  const commandMeta = {
    chatId: ctx.chat.id,
    ephemeral_message_id: ctx.msg.ephemeral_message_id,
    message_id: ctx.msg.message_id,
    date: ctx.msg.date,
  }
  const ageSeconds = Math.floor(Date.now() / 1000) - ctx.msg.date
  if (ageSeconds > TIP_COMMAND_MAX_AGE_SECONDS) {
    ctx.log.warn(commandMeta, 'Stale tip command skipped')
    return
  }
  const {sats, username} = requestOf(ctx)
  if (sats !== 0) {
    const claimed = await getRuntime().tipCommands.claim({
      chatId: ctx.chat.id,
      fromUserId: ctx.from.id,
      messageId: ctx.msg.ephemeral_message_id ?? ctx.msg.message_id,
      date: ctx.msg.date,
    })
    if (!claimed) {
      ctx.log.info(commandMeta, 'Duplicate tip command skipped')
      return
    }
  }
  if (sats === 0) {
    await deleteMessageSafely(ctx)
    return
  }

  // A second /tip typed while the first is still going is a new message, so the claim above
  // cannot catch it. Refuse it before it reaches a wallet.
  const release = getRuntime().tipInFlight.tryAcquire(ctx.from.id)
  if (!release) {
    ctx.log.info({...commandMeta, sats}, 'Tip skipped: previous tip of this sender is in flight')
    await deleteMessageSafely(ctx)
    await replyOnlyToSenderOrDm(ctx, ctx.t('tip.already-sending'))
    return
  }
  const cancelHint = scheduleProgressHint(ctx, sats)
  const timer = createStepTimer()
  const timingMeta = {
    ...commandMeta,
    sats,
    // Telegram delivery lag: whole seconds between the message date and this handler starting.
    since_message_s: ageSeconds,
  }
  try {
    await sendTip(ctx, {sats, username, timer, commandMeta, timingMeta, release, cancelHint})
  } finally {
    release()
    cancelHint()
  }
}

async function sendTip(
  ctx: Context,
  {
    sats,
    username,
    timer,
    commandMeta,
    timingMeta,
    release,
    cancelHint,
  }: {
    sats: number
    username: string | undefined
    timer: StepTimer
    commandMeta: Record<string, unknown>
    timingMeta: Record<string, unknown>
    release: () => void
    cancelHint: () => void
  },
) {
  await deleteMessageSafely(ctx)
  timer.step('delete_command_ms')
  await ctx.replyWithChatAction('typing').catch(() => null)
  timer.step('chat_action_ms')

  let resolved: ResolvedTipRecipient
  try {
    const next = await getToUser(ctx, username)
    if (!next) throw new NoRecipientError()
    resolved = next
  } catch (error) {
    attachErrorAnalytics(error, tipAnalyticsBase(sats, username))
    throw error
  }
  timer.step('resolve_recipient_ms')

  const {user: toUser, viaPlatformBot} = resolved
  if (toUser.id === ctx.user.id) {
    const error = new ToYourselfError()
    attachErrorAnalytics(error, {
      ...tipAnalyticsBase(sats, username),
      ...recipientAnalytics(resolved),
    })
    throw error
  }

  try {
    const usedNwc = Boolean(ctx.user.nwcTips && ctx.user.nwc)
    try {
      if (usedNwc && ctx.user.nwc) {
        const toUserWallet = await getUserWallet(toUser.id)
        const invoice = await toUserWallet.createInvoice({sats})
        timer.step('recipient_invoice_ms')
        await ctx.user.nwc.payInvoice(invoice.bolt11)
        timer.step('nwc_pay_ms')
      } else await internalTransfer(ctx.user.id, toUser.id, sats, timer)
    } catch (error) {
      ctx.log.info({...timingMeta, timings: timer.snapshot()}, 'Tip did not complete')
      throw error
    } finally {
      // The money has moved or the attempt is over. Everything below is the receipt, and a new
      // tip of this sender is legitimate again.
      release()
      cancelHint()
    }

    ctx.log.info(
      {
        ...commandMeta,
        toUserId: toUser.id,
        sats,
        source: usedNwc ? 'nwc' : 'internal',
        viaPlatformBot,
      },
      'Tip sent',
    )

    const replyTo = ctx.message.reply_to_message
    const toChatCreator = (!username && !replyTo) || !!replyTo?.sender_chat
    const toMessageId = replyTo?.message_id

    captureBotEvent(
      getRuntime().posthog,
      'tip_sent',
      {
        amount_sats: sats,
        payment_method: usedNwc ? 'nwc' : 'internal',
        recipient_id: toUser.id,
        recipient_username: toUser.username ?? null,
        to_chat_creator: toChatCreator,
        has_reply: Boolean(toMessageId),
        via_platform_bot: viaPlatformBot,
        since_message_s: timingMeta.since_message_s,
        // Time per step up to the payment, so a slow tip can be traced to its stage.
        timings_ms: timer.snapshot(),
        ...(viaPlatformBot
          ? {
              attempted_recipient_id: resolved.attemptedRecipientId ?? ctx.me.id,
              attempted_recipient_username:
                resolved.attemptedRecipientUsername ?? ctx.me.username?.toLowerCase() ?? null,
            }
          : {}),
      },
      {chatId: ctx.chat.id},
    )

    // Group confirmation names the intended target (the bot), not the admin wallet.
    const publicRecipient = viaPlatformBot
      ? ({
          ...toUser,
          username: ctx.me.username?.toLowerCase(),
          firstName: ctx.me.first_name,
        } satisfies User)
      : toUser

    // The sender is waiting on this message. Everything else (voluntary donation, the recipient's
    // private notice with its USD rate and balance reads) goes after it, so none of it can delay
    // the confirmation. A refused confirmation must not skip the donation, as before.
    let confirmFailure: {error: unknown} | undefined
    try {
      await notifyGroupTip(ctx, publicRecipient, sats, toMessageId, toChatCreator)
    } catch (error) {
      confirmFailure = {error}
    }
    timer.step('confirm_ms')

    // Best-effort voluntary platform donation — after main pay; failures only notify in PM.
    await getRuntime().donationCollect.tryCollect({
      userId: ctx.user.id,
      baseAmountSats: sats,
      kind: 'tip',
      preferredRail: usedNwc ? 'nwc' : 'internal',
      nwc: usedNwc ? ctx.user.nwc : undefined,
      nwcUrl: ctx.user.nwcUrl,
      user: ctx.user,
    })
    timer.step('donation_ms')

    if (confirmFailure) throw confirmFailure.error
    await notifySatsReceived(toUser.id, sats, ctx.from.username)
    timer.step('notify_recipient_ms')
    // Last, so the offer can never delay the confirmation or the recipient's notice.
    await offerDonationAfterTip(ctx)
    timer.step('donation_offer_ms')
    ctx.log.info({...timingMeta, timings: timer.snapshot()}, 'Tip timings')
  } catch (error) {
    attachErrorAnalytics(error, {
      ...tipAnalyticsBase(sats, username),
      ...recipientAnalytics(resolved),
    })
    throw error
  }
}

/**
 * Tells the sender the tip is on its way when it is still running after TIP_PROGRESS_HINT_MS.
 * Only the sender sees it, and it is removed when the tip ends. Returns the stop function.
 */
function scheduleProgressHint(ctx: Context, sats: number): () => void {
  const {TIP_PROGRESS_HINT_MS, TEMP_MESSAGE_DELAY_MS} = getRuntime().config
  return startEphemeralHint(ctx, ctx.t('tip.sending', {sats}), {
    delayMs: TIP_PROGRESS_HINT_MS,
    retryDeleteMs: TEMP_MESSAGE_DELAY_MS,
  })
}

function tipAnalyticsBase(sats: number, username?: string) {
  return {
    amount_sats: sats,
    tip_username: username ?? null,
  }
}

function recipientAnalytics(resolved: ResolvedTipRecipient) {
  return {
    recipient_id: resolved.user.id,
    recipient_username: resolved.user.username ?? null,
    via_platform_bot: resolved.viaPlatformBot,
    ...(resolved.attemptedRecipientId !== undefined
      ? {attempted_recipient_id: resolved.attemptedRecipientId}
      : {}),
    ...(resolved.attemptedRecipientUsername !== undefined
      ? {attempted_recipient_username: resolved.attemptedRecipientUsername}
      : {}),
  }
}

/** The composer only routes accepted triggers here, so re-matching cannot come back empty. */
function requestOf(ctx: Context): TipRequest {
  const request = matchTipRequest(tipText(ctx), ctx.me.username)
  if (request === null || request === 'invalid') {
    throw new Error(`tipCommand received an unmatched trigger: ${request}`)
  }
  return request
}

async function getToUser(ctx: Context, username?: string): Promise<ResolvedTipRecipient | null> {
  if (username) {
    if (isOurBotUsername(ctx, username)) {
      return resolvePlatformBotTip({
        attemptedRecipientId: ctx.me.id,
        attemptedRecipientUsername: username,
      })
    }
    const user = await getUserByUsername(username)
    if (!user) throw new UserDoesNotHaveWalletError()
    return {user, viaPlatformBot: false}
  }
  if (ctx.message.reply_to_message) {
    const {reply_to_message} = ctx.message
    const {from, sender_chat} = reply_to_message
    if (sender_chat) {
      const user = await getUserFromChatCreator(ctx, sender_chat.id)
      if (!user) throw new UserDoesNotHaveWalletError()
      return {user, viaPlatformBot: false}
    }
    if (from) {
      const {id, username: fromUsername, is_bot, language_code} = from
      if (id === ctx.me.id) {
        return resolvePlatformBotTip({
          attemptedRecipientId: id,
          attemptedRecipientUsername: fromUsername?.toLowerCase() ?? null,
        })
      }
      if (is_bot || id === 777000) {
        // Other bots / Telegram service — not a tippable wallet.
        throw new ToBotError({
          analytics: {
            attempted_recipient_id: id,
            attempted_recipient_username: fromUsername?.toLowerCase() ?? null,
            attempted_is_bot: is_bot,
          },
        })
      }
      const user = await getOrCreateUser({id, username: fromUsername, languageCode: language_code})
      return {user, viaPlatformBot: false}
    }
  }
  const user = await getUserFromChatCreator(ctx)
  return user ? {user, viaPlatformBot: false} : null
}

/**
 * Tips addressed to this bot land on the first configured admin's ZapGram wallet.
 * No ADMIN_TELEGRAM_IDS → same refusal as tipping any other bot.
 */
async function resolvePlatformBotTip(attempted: {
  attemptedRecipientId: number
  attemptedRecipientUsername?: string | null
}): Promise<ResolvedTipRecipient> {
  const adminId = getRuntime().config.ADMIN_TELEGRAM_IDS[0]
  if (!adminId) {
    throw new ToBotError({
      analytics: {
        attempted_recipient_id: attempted.attemptedRecipientId,
        attempted_recipient_username: attempted.attemptedRecipientUsername ?? null,
        attempted_is_bot: true,
        via_platform_bot: false,
      },
    })
  }
  const user = await getOrCreateUser({id: adminId})
  return {
    user,
    viaPlatformBot: true,
    attemptedRecipientId: attempted.attemptedRecipientId,
    attemptedRecipientUsername: attempted.attemptedRecipientUsername ?? null,
  }
}

function isOurBotUsername(ctx: Context, username: string): boolean {
  const botUsername = ctx.me.username?.toLowerCase()
  return Boolean(botUsername && username === botUsername)
}

export async function notifyGroupTip(
  ctx: Context,
  toUser: User,
  sats: number,
  toMessageId?: number,
  toChatCreator?: boolean,
) {
  const recipient = toUser.username ? `@${toUser.username}` : toUser.firstName || 'no'
  const sender = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name
  const reply_parameters = toMessageId ? {message_id: toMessageId} : undefined

  if (toChatCreator) {
    if (reply_parameters) {
      return ctx.reply(ctx.t('tip.to-author-of-the-message', {sender, sats}), {reply_parameters})
    }
    return ctx.reply(ctx.t('tip.to-chat-owner', {sender, sats}))
  }
  return ctx.reply(ctx.t('tip.to-user', {sender, sats, recipient}), {reply_parameters})
}
