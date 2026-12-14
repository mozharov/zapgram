import {InsufficientFundsError} from '@core/errors/insufficient-funds.js'
import {satsToMsats} from '@core/money/sats.js'
import type {User} from '@infra/db/types.js'
import type {StepTimer} from '@modules/tipping/step-timer.js'
import {getUserWallet} from '@modules/wallet/user-wallet.service.js'
import {getRuntime} from '../../runtime.js'

/**
 * @param timer - receives `sender_wallet_ms`, `recipient_wallet_ms`, `invoice_ms` and `pay_ms`,
 *   one per LNbits stage, so a slow transfer shows which stage stalled.
 */
export async function internalTransfer(
  fromUserId: User['id'],
  toUserId: User['id'],
  sats: number,
  timer?: StepTimer,
) {
  const {log} = getRuntime()
  const fromUserWallet = await getUserWallet(fromUserId)
  timer?.step('sender_wallet_ms')
  if (fromUserWallet.balance < satsToMsats(sats)) {
    log.info(
      {fromUserId, toUserId, sats, balanceMsats: fromUserWallet.balance},
      'Internal transfer rejected: insufficient balance',
    )
    throw new InsufficientFundsError()
  }
  const toUserWallet = await getUserWallet(toUserId)
  timer?.step('recipient_wallet_ms')
  const invoice = await toUserWallet.createInvoice({sats})
  timer?.step('invoice_ms')
  await fromUserWallet.payInvoice(invoice.bolt11, {knownInternal: true})
  timer?.step('pay_ms')
  log.info(
    {fromUserId, toUserId, sats, paymentHash: invoice.payment_hash},
    'Internal transfer settled',
  )
}
