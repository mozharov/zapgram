import {captureBotEvent} from '@telegram/analytics.js'
import {staticCallback} from '@telegram/callback-data.js'
import type {BotContext} from '@telegram/context.js'
import {showLivingMenu} from '@telegram/helpers/living-menu.js'
import {InlineKeyboard} from 'grammy'
import {getRuntime} from '../../../runtime.js'

export const TIP_IN_PRIVATE_HINT_SHOWN_EVENT = 'tip_in_private_hint_shown' as const

export async function privateTipHint(ctx: BotContext) {
  const keyboard = new InlineKeyboard()
    .url(ctx.t('button.add-to-group'), `https://t.me/${ctx.me.username}?startgroup=true`)
    .row()
    .text(ctx.t('button.back'), staticCallback.wallet)

  await showLivingMenu(ctx, () => ctx.reply(ctx.t('dm-tip-hint'), {reply_markup: keyboard}))
  capturePrivateTipHint(ctx.log)
}

export function capturePrivateTipHint(
  log: {warn: (bindings: object, message?: string) => void},
  posthog?: Parameters<typeof captureBotEvent>[0],
): void {
  try {
    captureBotEvent(posthog ?? getRuntime().posthog, TIP_IN_PRIVATE_HINT_SHOWN_EVENT, {})
  } catch (error) {
    log.warn(
      {errorName: error instanceof Error ? error.name : 'Error'},
      'tip_in_private_hint_shown capture failed',
    )
  }
}
