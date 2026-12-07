import {afterEach, beforeEach, expect, test} from 'bun:test'
import {conversationsTable, pendingInvoicesTable} from '@infra/db/schema.js'
import {changingPrice} from '@modules/chats/telegram/conversations/changing-price.js'
import {editCustomMessage} from '@modules/chats/telegram/conversations/edit-custom-message.js'
import {creatingInvoice} from '@modules/invoices/telegram/conversations/creating-invoice.js'
import {payingInvoice} from '@modules/invoices/telegram/conversations/paying-invoice.js'
import {sendingToUser} from '@modules/tipping/telegram/sending-to-user.js'
import {connectingNWC} from '@modules/wallet/telegram/conversations/connecting-nwc.js'
import {
  chatCustomMessageEditRoute,
  chatsPageRoute,
  donationPercentRoute,
  staticCallback,
} from '@telegram/callback-data.js'
import {registeredConversations} from '@telegram/composition.js'
import type {Update} from 'grammy/types'
import {expectNoConversations, expectNoErrors, expectPayoutsExactly} from '../asserts.js'
import {decodeMintedInvoice, mintInvoice} from '../fakes/bolt11.js'
import {CHAT_GROUP, USER_A, USER_B} from '../fixtures/ids.js'
import {seedChat, seedPendingInvoice, seedUser} from '../fixtures/seed.js'
import {privateCallback, privateCommand, privateText, type TestUpdate} from '../fixtures/updates.js'
import {createE2E, type E2E} from '../harness.js'
import {capturesOf, recordPosthog} from '../record-posthog.js'
import {expectDelta, expectLedgerBalanced, snapshot} from '../state.js'
import {scenarioCoverage} from './coverage.js'

export const COVERS = scenarioCoverage.invoices

/**
 * Lightning invoices and the six conversations that surround them.
 *
 * A conversation is the only place in the bot where one user action spans several updates, so the
 * questions worth asking are about the seams: what the world looks like between two steps, what a
 * cancel leaves behind, and which halts let the update fall through to the handler below.
 *
 * Two behaviours are asserted throughout and are easy to misread as noise:
 *
 * - migrated text prompts distinguish their own Cancel button by message ID. It edits that prompt
 *   and consumes the callback; a command or callback from another message edits the prompt and
 *   falls through to its normal handler. Callback-only invoice steps are migrated separately.
 * - a conversation writes exactly one `conversations` row, keyed by chat. It appears when the
 *   conversation is entered and is gone the moment it ends, however it ends.
 *
 * NWC is never connected here, so paying an invoice has a single payable wallet: the wallet step
 * is a confirmation naming ZapGram rather than a picker.
 */

const AMOUNT = 1000
const MEMO = 'coffee'
/** Appended to every invoice memo by `buildInvoiceMemo`, built from `BOT_USERNAME`. */
const MEMO_FOOTER = 'Powered by t.me/zap_gram_bot'
const PENDING_SATS = 21
const FOREIGN_SATS = 100

let e2e: E2E

beforeEach(async () => {
  // BOT_USERNAME only matters for the memo footer, and a footer reading "t.me/undefined" would
  // make the "footer is stripped from the caption" assertion prove nothing.
  e2e = await createE2E({env: {BOT_USERNAME: 'zap_gram_bot'}})
  await seedUser(e2e, {id: USER_A, username: 'user_a', firstName: 'User A'})
})

afterEach(async () => {
  await e2e.dispose()
})

// --- Creating an invoice ---

test('a stored version-0 conversation is discarded and the next update can start a new one', async () => {
  await enterCreateInvoiceAtAmount()
  const saved = await e2e.db.select().from(conversationsTable)
  expect(saved).toHaveLength(1)
  const row = saved[0]
  if (!row) throw new Error('Expected a suspended invoice conversation')
  expect(row.version).toEqual([0, 1])
  // Keep a real suspended replay log, but mark it as persisted before the op sequence changed.
  await e2e.db.update(conversationsTable).set({version: [0, 0]})

  // Replaying the amount wait would mint an invoice. This update must reach the text fallback.
  await e2e.send(privateText(String(AMOUNT)))
  expect(e2e.tg.of('sendRichMessage')).toHaveLength(1)
  expect(await e2e.db.select().from(pendingInvoicesTable)).toEqual([])
  expect(e2e.ln.state.payments).toHaveLength(0)
  // Ignored on read; the adapter row is only replaced when another conversation is written.
  expect(await e2e.db.select().from(conversationsTable)).toEqual([{...row, version: [0, 0]}])

  await enterCreateInvoiceAtQr()
  expect(await conversationVersion()).toEqual([0, 1])
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expect(e2e.ln.state.payments).toHaveLength(1)
  expect(e2e.ln.state.payments.filter(payment => payment.out || payment.paid)).toHaveLength(0)
  await e2e.send(
    privateCallback(staticCallback.wallet, {messageId: requiredInvoiceHostMessageId()}),
  )
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('the create-invoice button opens a conversation asking for an amount', async () => {
  await expectDelta(e2e, () => e2e.send(privateCallback(staticCallback.createInvoice)), {
    db: {conversations: {added: 1}},
    telegram: [{method: 'editMessageText', to: USER_A, text: /Creating Lightning invoice/}],
  })

  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Enter the amount of sats/)
  expect(keyboardOf(e2e.tg.last('editMessageText'))).toEqual(['cancel'])
  expectNoErrors(e2e.logs)
})

test('the amount step mints an invoice without a memo and offers Add memo', async () => {
  await e2e.send(privateCallback(staticCallback.createInvoice))

  await expectDelta(e2e, () => e2e.send(privateText(String(AMOUNT))), {
    db: {conversations: {changed: 1}, pendingInvoices: {added: 1}},
    lnbits: {payments: [{out: false, sats: AMOUNT, times: 1}]},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {
        method: 'sendWidget',
        to: USER_A,
        text: /Amount: <b>1\D?000 sats(?: \(\$[^)]+\))?<\/b>/,
      },
    ],
  })

  expect(keyboardOf(e2e.tg.last('sendWidget'))).toEqual([
    staticCallback.addInvoiceMemo,
    staticCallback.wallet,
  ])
  expect(lastInvoiceMemo()).toBe(MEMO_FOOTER)
  expect(lastInvoiceCaption()).toContain('Wallet: <b>ZapGram</b>')
  expect(lastInvoiceCaption()).toContain('<blockquote expandable>')
  expect(lastInvoiceCaption()).not.toContain('Description:')
  expectNoErrors(e2e.logs)
})

test('a rejected sendWidget falls back to the QR photo and leaves no widget pointer', async () => {
  await e2e.send(privateCallback(staticCallback.createInvoice))
  e2e.tg.fail('sendWidget', {error_code: 400, description: 'Bad Request: WIDGETS_DISABLED'})

  await expectDelta(e2e, () => e2e.send(privateText(String(AMOUNT))), {
    db: {conversations: {changed: 1}, pendingInvoices: {added: 1}},
    lnbits: {payments: [{out: false, sats: AMOUNT, times: 1}]},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'sendWidget', to: USER_A},
      {method: 'editMessageMedia', to: USER_A, text: /Amount: <b>1\D?000 sats/},
    ],
  })

  const row = await onlyPendingInvoice()
  expect(row.widgetChatId).toBeNull()
  expect(row.widgetMessageId).toBeNull()
  expect(lastInvoiceCaption()).toContain('<blockquote expandable>')
  expectNoErrors(e2e.logs)
})

test('wallet on the QR step sends a new wallet and drops the invoice keyboard', async () => {
  await enterCreateInvoiceAtQr()
  const qrMessageId = requiredInvoiceHostMessageId()

  await expectDelta(
    e2e,
    () =>
      e2e.send(
        privateCallback(staticCallback.wallet, {
          messageId: qrMessageId,
        }),
      ),
    {
      db: {conversations: {removed: 1}},
      telegram: [
        {method: 'answerCallbackQuery'},
        {method: 'editMessageReplyMarkup', to: USER_A},
        {method: 'sendRichMessage', to: USER_A, text: /Wallet/},
      ],
    },
  )

  expect(e2e.tg.last('editMessageReplyMarkup')).toMatchObject({
    message_id: qrMessageId,
    reply_markup: {inline_keyboard: []},
  })
  expect(e2e.tg.of('editMessageCaption')).toHaveLength(0)
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('invoice analytics runs once when Wallet replays the issued invoice', async () => {
  const events = recordPosthog(e2e)
  await enterCreateInvoiceAtAmount()
  expect(capturesOf(events, 'wallet_resolved')).toHaveLength(1)
  await e2e.send(privateText(String(AMOUNT)))
  const row = await onlyPendingInvoice()
  const created = capturesOf(events, 'invoice_created')
  expect(created).toHaveLength(1)
  expect(created[0]?.properties).toEqual({
    payment_hash: row.paymentHash,
    amount_sats: AMOUNT,
    wallet_type: 'internal',
    has_memo: false,
    memo_path: 'none',
    is_replacement: false,
  })

  await e2e.send(
    privateCallback(staticCallback.wallet, {messageId: requiredInvoiceHostMessageId()}),
  )

  expect(capturesOf(events, 'invoice_created')).toEqual(created)
  expect(capturesOf(events, 'wallet_resolved')).toHaveLength(1)
  expect(capturesOf(events, 'wallet_resolved')[0]?.properties).toEqual({
    flow: 'create_invoice',
    selection: 'no_nwc',
    wallet_type: 'internal',
    required_sats: undefined,
  })
  expect(await e2e.db.select().from(pendingInvoicesTable)).toEqual([row])
  expect(e2e.ln.state.payments).toHaveLength(1)
  expect(e2e.ln.state.payments.filter(payment => payment.out || payment.paid)).toHaveLength(0)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('two invoices for the same amount have separate analytics and payment hashes', async () => {
  const events = recordPosthog(e2e)
  for (let i = 0; i < 2; i++) {
    await enterCreateInvoiceAtQr()
    await e2e.send(
      privateCallback(staticCallback.wallet, {messageId: requiredInvoiceHostMessageId()}),
    )
  }

  const rows = await e2e.db.select().from(pendingInvoicesTable)
  const created = capturesOf(events, 'invoice_created')
  expect(rows).toHaveLength(2)
  expect(created).toHaveLength(2)
  const hashes = created.map(event => event.properties?.payment_hash)
  expect(new Set(hashes).size).toBe(2)
  expect(hashes.sort()).toEqual(rows.map(row => row.paymentHash).sort())
  expect(created.every(event => event.properties?.amount_sats === AMOUNT)).toBe(true)
  expect(capturesOf(events, 'wallet_resolved')).toHaveLength(2)
  expect(e2e.ln.state.payments).toHaveLength(2)
  expect(e2e.ln.state.payments.filter(payment => payment.out || payment.paid)).toHaveLength(0)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('memo retries do not repeat analytics and the replacement carries its own hash', async () => {
  const events = recordPosthog(e2e)
  await enterCreateInvoiceAtMemo()
  await e2e.send(privateText('x'.repeat(151)))
  expect(capturesOf(events, 'invoice_created')).toHaveLength(1)
  expect(capturesOf(events, 'wallet_resolved')).toHaveLength(1)
  expect(capturesOf(events, 'invoice_memo_add_tapped')).toHaveLength(1)

  await e2e.send(privateText(MEMO))

  const rows = await e2e.db.select().from(pendingInvoicesTable)
  const created = capturesOf(events, 'invoice_created')
  expect(rows).toHaveLength(2)
  expect(created).toHaveLength(2)
  expect(created.map(event => event.properties?.payment_hash).sort()).toEqual(
    rows.map(row => row.paymentHash).sort(),
  )
  expect(created[1]?.properties).toMatchObject({
    amount_sats: AMOUNT,
    wallet_type: 'internal',
    has_memo: true,
    memo_path: 'added_after',
    is_replacement: true,
  })
  expect(capturesOf(events, 'wallet_resolved')).toHaveLength(1)
  expect(capturesOf(events, 'invoice_memo_add_tapped')).toHaveLength(1)
  expect(e2e.ln.state.payments).toHaveLength(2)
  expect(e2e.ln.state.payments.filter(payment => payment.out || payment.paid)).toHaveLength(0)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('a finished invoice is one pending row, one LNbits invoice and one QR photo', async () => {
  await enterCreateInvoiceAtQr()

  const row = await onlyPendingInvoice()
  const decoded = decodeMintedInvoice(row.paymentRequest)
  expect(row.userId).toBe(USER_A)
  expect(decoded?.paymentHash).toBe(row.paymentHash)
  expect(decoded?.amountMsat).toBe(AMOUNT * 1000)
  // The default expiry is a day, and it is LNbits that decides it: the row stores what came back.
  expect(hoursFromNow(row.expiresAt)).toBeGreaterThan(23)
  expect(hoursFromNow(row.expiresAt)).toBeLessThan(25)
  // Instant notify path: createInvoice must register an LNbits webhook for this host.
  const createBody = e2e.ln.requests.find(
    r => r.method === 'POST' && r.path === '/api/v1/payments' && bodyOutFalse(r.body),
  )?.body as Record<string, unknown> | undefined
  expect(createBody?.webhook).toBe(
    `https://test.local/lnbits/webhook/${e2e.container.config.BOT_WEBHOOK_SECRET}`,
  )
  expectNoErrors(e2e.logs)
})

test('adding a memo remints the invoice and edits the QR without the Add memo button', async () => {
  await enterCreateInvoiceAtQr()
  const previous = await onlyPendingInvoice()

  await openMemoPrompt()

  await expectDelta(e2e, () => e2e.send(privateText(MEMO)), {
    db: {
      conversations: {removed: 1},
      // Old no-memo invoice stays tracked: its BOLT11 can still be paid.
      pendingInvoices: {added: 1, changed: 1},
    },
    lnbits: {payments: [{out: false, sats: AMOUNT, times: 1}]},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'editMessageWidgetData', to: USER_A},
      {method: 'editMessageCaption', to: USER_A, text: /Description: <b>coffee<\/b>/},
    ],
  })

  const rows = await e2e.db.select().from(pendingInvoicesTable)
  expect(rows).toHaveLength(2)
  expect(rows.some(row => row.paymentRequest === previous.paymentRequest)).toBe(true)
  expect(rows.some(row => row.paymentRequest !== previous.paymentRequest)).toBe(true)

  expect(lastInvoiceMemo()).toBe(`${MEMO}\n\n${MEMO_FOOTER}`)
  expect(lastInvoiceCaption()).toContain(`Description: <b>${MEMO}</b>`)
  expect(lastInvoiceCaption()).not.toContain(MEMO_FOOTER)
  expect(lastInvoiceCaption()).not.toContain(previous.paymentRequest)
  // The QR becomes the receipt in place: no more wallet-edit row, just the self-disappearing
  // "Open wallet" button `closeLivingMenu` appends.
  expect(keyboardOf(e2e.tg.last('editMessageCaption'))).toEqual([staticCallback.openMenu])
  expectNoErrors(e2e.logs)
})

test('a failed widget edit on memo remint sends one photo and retires the old caption', async () => {
  await enterCreateInvoiceAtQr()
  const previous = await onlyPendingInvoice()
  await openMemoPrompt()
  e2e.tg.fail('editMessageWidgetData', {
    error_code: 400,
    description: 'Bad Request: WIDGET_EDIT_FAILED',
  })

  await expectDelta(e2e, () => e2e.send(privateText(MEMO)), {
    db: {
      conversations: {removed: 1},
      pendingInvoices: {added: 1},
    },
    lnbits: {payments: [{out: false, sats: AMOUNT, times: 1}]},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'editMessageWidgetData', to: USER_A},
      {method: 'sendPhoto', to: USER_A, text: /Description: <b>coffee<\/b>/},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'editMessageCaption', to: USER_A, text: /sent as a separate message/},
    ],
  })

  const rows = await e2e.db.select().from(pendingInvoicesTable)
  const kept = rows.find(row => row.paymentRequest === previous.paymentRequest)
  const reminted = rows.find(row => row.paymentRequest !== previous.paymentRequest)
  expect(kept).toMatchObject({
    widgetChatId: previous.widgetChatId,
    widgetMessageId: previous.widgetMessageId,
  })
  expect(reminted?.widgetMessageId).toBeNull()
  expect(e2e.tg.of('sendPhoto')).toHaveLength(1)
  expect(e2e.tg.of('editMessageMedia')).toHaveLength(0)
  const retired = String(e2e.tg.last('editMessageCaption')?.caption)
  expect(retired).not.toMatch(/Enter a memo/)
  expect(retired).not.toMatch(/replaced by a new one/)
  expectNoErrors(e2e.logs)
})

test('a memo remint does not retarget a widget whose invoice was already claimed', async () => {
  await enterCreateInvoiceAtQr()
  const previous = await onlyPendingInvoice()
  await openMemoPrompt()
  await e2e.container.invoices.deleteByPaymentRequest(previous.paymentRequest)

  await expectDelta(e2e, () => e2e.send(privateText(MEMO)), {
    db: {conversations: {removed: 1}, pendingInvoices: {added: 1}},
    lnbits: {payments: [{out: false, sats: AMOUNT, times: 1}]},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
      {method: 'sendPhoto', to: USER_A, text: /Description: <b>coffee<\/b>/},
      {method: 'editMessageReplyMarkup', to: USER_A},
    ],
  })

  const restored = String(e2e.tg.last('editMessageCaption')?.caption)
  expect(restored).not.toMatch(/Enter a memo/)
  expect(restored).not.toMatch(/sent as a separate message/)
  expect(e2e.tg.of('editMessageWidgetData')).toHaveLength(0)
  expect(e2e.tg.of('sendPhoto')).toHaveLength(1)
  expect(e2e.tg.of('editMessageMedia')).toHaveLength(0)
  const rows = await e2e.db.select().from(pendingInvoicesTable)
  expect(rows).toHaveLength(1)
  expect(rows[0]?.widgetMessageId).toBeNull()
  expect(rows[0]?.paymentRequest).not.toBe(previous.paymentRequest)
  expectNoErrors(e2e.logs)
})

test('an LNbits that refuses to mint the invoice leaves no pending row behind', async () => {
  await e2e.send(privateCallback(staticCallback.createInvoice))
  e2e.ln.state.failAlways({method: 'POST', path: '/api/v1/payments'}, {status: 500, body: {}})

  await expectDelta(e2e, () => e2e.send(privateText(String(AMOUNT))), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /Failed to create the Lightning invoice/},
    ],
  })

  // Mint is attempted once (`got` does not retry POST); domain mapping adds a third log line.
  expect(errorMessages()).toEqual([
    'POST /api/v1/payments: HTTP error',
    'Error creating invoice',
    'Bot error',
  ])
})

// --- Paying an invoice ---

test('a message containing a bolt11 opens invoice details and the payment confirmation', async () => {
  // Minted before the window: issuing it is an LNbits event, and the point here is what the
  // *message* does. Balance is checked before a wallet can be offered.
  credit(USER_A, 1000)
  const invoice = foreignInvoice()

  await expectDelta(e2e, () => e2e.send(privateText(invoice.bolt11)), {
    db: {conversations: {added: 1}},
    telegram: [
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /Invoice review/},
    ],
  })

  const review = e2e.tg.last('sendMessage')
  expect(String(review?.text)).toContain('<blockquote expandable>')
  expect(String(review?.text)).toMatch(/Created:/)
  expect(String(review?.text)).not.toMatch(/Created at:/)
  expect(String(review?.text)).toMatch(/Paying from your ZapGram wallet\. Confirm the payment/)
  expect(String(review?.text)).not.toMatch(/Expires:[\s\S]*?<\/b>\n{3,}<blockquote/)
  expect(review?.link_preview_options).toEqual({is_disabled: true})
  expect(plainCallbacks(review)).toEqual(['internal', 'cancel'])
  expectNoErrors(e2e.logs)
})

test('an invoice pasted from Send is deleted and folded into the host review', async () => {
  credit(USER_A, 1000)
  const invoice = foreignInvoice()
  await e2e.send(privateCallback(staticCallback.payInvoice))

  await expectDelta(e2e, () => e2e.send(privateText(invoice.bolt11)), {
    db: {conversations: {changed: 1}},
    telegram: [
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'deleteMessage', to: USER_A},
      {method: 'editMessageText', to: USER_A, text: /Invoice review/},
    ],
  })

  const review = e2e.tg.last('editMessageText')
  expect(String(review?.text)).toMatch(/issued elsewhere/)
  expect(String(review?.text)).toMatch(/Paying from your ZapGram wallet\. Confirm the payment/)
  expect(String(review?.text)).toContain('<blockquote expandable>')
  expect(review?.link_preview_options).toEqual({is_disabled: true})
  expect(plainCallbacks(review)).toEqual(['internal', 'cancel'])
  expectNoErrors(e2e.logs)
})

test('an invoice the bot issued itself is paid with a zero fee', async () => {
  const pending = await seedRecipientInvoice()
  credit(USER_A, 1000)
  const mark = e2e.ln.requests.length

  await e2e.send(privateText(pending.paymentRequest))
  await e2e.send(confirmWallet())

  const receipt = String(e2e.tg.last('editMessageText')?.text)
  expect(receipt).toMatch(/Fee: <b>0 sats(?: \(\$[^)]+\))?<\/b>/)
  // An invoice this instance issued is settled internally. Status still checks availability,
  // but no routing reserve is needed and a healthy zero backend balance would be fine.
  const paths = lnPathsSince(mark)
  expect(paths.filter(path => path === 'GET /api/v1/payments/fee-reserve')).toHaveLength(0)
  expect(paths).toContain('GET /api/v1/status')
  expect(paths.some(path => path.startsWith('GET /api/v1/payments/'))).toBe(true)
  expectNoErrors(e2e.logs)
})

test('paying a foreign invoice reports the fee on the receipt', async () => {
  credit(USER_A, 1000)
  await e2e.send(privateText(foreignInvoice().bolt11))
  await e2e.send(confirmWallet())

  const receipt = String(e2e.tg.last('editMessageText')?.text)
  expect(receipt).toMatch(/Fee: <b>\d+ sats(?: \(\$[^)]+\))?<\/b>/)
  expect(receipt).toContain('Wallet: <b>ZapGram</b>')
  expectNoErrors(e2e.logs)
})

test('paying a pending invoice moves the sats, drops the row and notifies the payee', async () => {
  const pending = await seedRecipientInvoice()
  credit(USER_A, 1000)
  await e2e.send(privateText(pending.paymentRequest))
  const before = await snapshot(e2e)

  await expectDelta(e2e, () => e2e.send(confirmWallet()), {
    db: {pendingInvoices: {removed: 1}, conversations: {removed: 1}},
    lnbits: {
      balances: {'100001 wallet': -PENDING_SATS, '100002 wallet': PENDING_SATS},
      payments: [
        {out: false, sats: PENDING_SATS, times: 1},
        {out: true, sats: PENDING_SATS, times: 1},
      ],
    },
    telegram: [
      {method: 'answerCallbackQuery'},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'sendMessage', to: USER_B, text: /You received payment for a Lightning invoice/},
      {method: 'editMessageText', to: USER_A, text: /Invoice paid/},
    ],
  })

  // An internal transfer costs nothing, so the payer is debited the invoice amount and no more.
  const receipt = String(e2e.tg.last('editMessageText')?.text)
  expect(receipt).toMatch(
    new RegExp(`Payment amount: <b>${PENDING_SATS} sats(?: \\(\\$[^)]+\\))?</b>`),
  )
  expect(receipt).toMatch(/Fee: <b>0 sats(?: \(\$[^)]+\))?<\/b>/)
  expect(receipt).toMatch(new RegExp(`Total: <b>${PENDING_SATS} sats(?: \\(\\$[^)]+\\))?</b>`))
  expect(receipt).toContain('Wallet: <b>ZapGram</b>')
  expect(receipt).toContain('Description: <b>E2E pending invoice</b>')
  expect(receipt).toContain('<blockquote expandable>')
  expect(receipt).not.toContain('Paying Lightning invoice')
  expect(e2e.tg.last('editMessageText')?.link_preview_options).toEqual({is_disabled: true})
  // The wizard's own screen becomes the receipt and keeps a self-disappearing "Open wallet" button
  // rather than sending the wallet screen as a separate message.
  expect(keyboardOf(e2e.tg.last('editMessageText'))).toContain(staticCallback.openMenu)
  expectLedgerBalanced(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('an expired invoice is reviewed without a pay button and ends the conversation', async () => {
  credit(USER_A, 1000)
  const expired = mintInvoice({
    sats: FOREIGN_SATS,
    description: 'stale',
    expirySec: 60,
    timestampSec: Math.floor(Date.now() / 1000) - 3600,
  })

  await expectDelta(e2e, () => e2e.send(privateText(expired.bolt11)), {
    telegram: [
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /Invoice expired/},
    ],
  })

  expect(keyboardOf(e2e.tg.last('sendMessage'))).toEqual([])
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('insufficient balance refuses payment before the review step', async () => {
  const invoice = foreignInvoice()

  await expectDelta(e2e, () => e2e.send(privateText(invoice.bolt11)), {
    telegram: [
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /Insufficient funds/},
    ],
  })

  await expectNoConversations(e2e.db)
  expect(errorMessages()).toEqual(['Bot error'])
})

test('a 520 for an already paid invoice leaves the pending row alone', async () => {
  const pending = await seedRecipientInvoice()
  credit(USER_A, 1000)
  e2e.ln.state.payInvoice({payerWallet: walletOf(USER_A), bolt11: pending.paymentRequest})
  await e2e.send(privateText(pending.paymentRequest))

  await expectDelta(e2e, () => e2e.send(confirmWallet()), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'answerCallbackQuery'},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /already been paid/},
    ],
  })

  // The row is the payee's claim on a payment that already happened; a failed second attempt at it
  // must not delete it. The pending-invoices job is what eventually clears it.
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expect(errorMessages()).toEqual([
    'POST /api/v1/payments: HTTP error',
    'Error paying invoice',
    'Bot error',
  ])
})

test('a wallet callback from another review message cannot pay the current invoice', async () => {
  credit(USER_A, 1000)
  await e2e.send(privateText(foreignInvoice().bolt11))
  const currentReviewId = requiredPromptMessageId()

  await expectDelta(
    e2e,
    () => e2e.send(privateCallback('internal', {messageId: currentReviewId + 1000})),
    {
      db: {conversations: {removed: 1}},
      // The interrupt replays the conversation, and the replay must not touch the review message
      // it is standing on: only the deactivating edit, then `unknownCallback` removing the stale
      // board the click came from. A third delete here would be the living menu deleting itself.
      telegram: [
        {method: 'editMessageText', to: USER_A, text: /Action canceled/},
        {method: 'deleteMessage', to: USER_A},
        {method: 'answerCallbackQuery', text: /Unknown button/},
      ],
    },
  )

  expectNoErrors(e2e.logs)
})

// --- Cancel, at every step of every conversation ---

const cancelCases: {
  conversation: string
  step: string
  reach: () => Promise<void>
  lifecyclePrompt: 'text' | 'host'
  parentText: RegExp
  parentMethod?: 'sendMessage' | 'sendRichMessage'
}[] = [
  {
    conversation: creatingInvoice.name,
    step: 'amount',
    reach: enterCreateInvoiceAtAmount,
    lifecyclePrompt: 'host',
    parentText: /Wallet/,
    parentMethod: 'sendRichMessage',
  },
  {
    conversation: payingInvoice.name,
    step: 'invoice',
    reach: enterPayInvoiceAtInvoice,
    lifecyclePrompt: 'host',
    parentText: /Wallet/,
  },
  {
    conversation: payingInvoice.name,
    step: 'wallet',
    reach: enterPayInvoiceAtReview,
    lifecyclePrompt: 'host',
    // This fixture reaches review by pasting an invoice, so no Send screen was active before it.
    parentText: /Wallet/,
    parentMethod: 'sendRichMessage',
  },
  {
    conversation: connectingNWC.name,
    step: 'url',
    reach: enterConnectNwcAtUrl,
    lifecyclePrompt: 'text',
    parentText: /NWC/,
  },
  {
    conversation: sendingToUser.name,
    step: 'username',
    reach: enterSendToUserAtUsername,
    lifecyclePrompt: 'host',
    parentText: /Wallet/,
  },
  {
    conversation: sendingToUser.name,
    step: 'amount',
    reach: enterSendToUserAtAmount,
    lifecyclePrompt: 'host',
    parentText: /Wallet/,
  },
  {
    conversation: changingPrice.name,
    step: 'price',
    reach: enterChangePriceAtPrice,
    lifecyclePrompt: 'host',
    parentText: /E2E paid chat/,
  },
  {
    conversation: editCustomMessage.name,
    step: 'russian',
    reach: enterCustomMessageAtRussian,
    lifecyclePrompt: 'text',
    parentText: /Join request message/,
  },
  {
    conversation: editCustomMessage.name,
    step: 'english',
    reach: enterCustomMessageAtEnglish,
    lifecyclePrompt: 'text',
    parentText: /Join request message/,
  },
]

for (const {conversation, step, reach, lifecyclePrompt, parentText, parentMethod} of cancelCases) {
  test(`cancel at the ${step} step of ${conversation} returns to its parent screen`, async () => {
    await reach()
    const update = privateCallback(staticCallback.cancel, {messageId: requiredPromptMessageId()})
    const parent = {
      method: parentMethod ?? ('sendMessage' as const),
      to: USER_A,
      text: parentText,
    }
    const telegram =
      lifecyclePrompt === 'host'
        ? [
            {method: 'answerCallbackQuery'},
            {method: 'editMessageText', to: USER_A, text: parentText},
          ]
        : [
            {method: 'answerCallbackQuery'},
            {method: 'editMessageText', to: USER_A, text: /Action canceled/},
            parent,
          ]

    await expectDelta(e2e, () => e2e.send(update), {
      db: {conversations: {removed: 1}},
      telegram,
    })

    await expectNoConversations(e2e.db)
    expectNoErrors(e2e.logs)
  })
}

test('cancelling the memo step keeps the QR as the receipt with an Open wallet button', async () => {
  await enterCreateInvoiceAtMemo()

  await expectDelta(
    e2e,
    () =>
      e2e.send(privateCallback(staticCallback.cancel, {messageId: requiredInvoiceHostMessageId()})),
    {
      db: {conversations: {removed: 1}},
      telegram: [
        {method: 'answerCallbackQuery'},
        {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
      ],
    },
  )

  // The QR becomes the receipt in place — no separate wallet message, just the self-disappearing
  // "Open wallet" button `closeLivingMenu` appends.
  expect(keyboardOf(e2e.tg.last('editMessageCaption'))).toEqual([staticCallback.openMenu])
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('the shared registry contains every installed conversation', () => {
  expect(registeredConversations.map(conversation => conversation.name).sort()).toEqual(
    [
      'broadcasting',
      'changingPrice',
      'connectingNWC',
      'creatingInvoice',
      'customDonateAmount',
      'customDonationPercent',
      'customMonthlyAmount',
      'editCustomMessage',
      'enablingOnchain',
      'payingInvoice',
      'payingLnurl',
      'requestingFeature',
      'sendingPayment',
      'sendingToUser',
    ].sort(),
  )
})

// --- Input a step cannot use ---

test('a memo longer than 150 characters keeps the existing no-memo invoice', async () => {
  await enterCreateInvoiceAtMemo()

  await expectDelta(e2e, () => e2e.send(privateText('m'.repeat(151))), {
    db: {conversations: {changed: 1}},
    telegram: [{method: 'sendMessage', to: USER_A, text: /Invalid memo/}],
  })

  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)

  await expectDelta(e2e, () => e2e.send(privateText(MEMO)), {
    db: {conversations: {removed: 1}, pendingInvoices: {added: 1, changed: 1}},
    lnbits: {payments: [{out: false, sats: AMOUNT, times: 1}]},
    telegram: [
      {method: 'deleteMessages', to: USER_A},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'editMessageWidgetData', to: USER_A},
      {method: 'editMessageCaption', to: USER_A, text: /Description:/},
    ],
  })

  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(2)
  expectNoErrors(e2e.logs)
})

test('ordinary text on the QR step drops the buttons and opens Wallet', async () => {
  await enterCreateInvoiceAtQr()
  const qrMessageId = requiredInvoiceHostMessageId()

  await expectDelta(e2e, () => e2e.send(privateText('add a memo')), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
      {method: 'sendRichMessage', to: USER_A, text: /Balance:/},
    ],
  })

  expect(Number(e2e.tg.last('editMessageCaption')?.message_id)).toBe(qrMessageId)
  // The QR becomes the receipt in place — no "cancelled" annotation, just the self-disappearing
  // "Open wallet" button `closeLivingMenu` appends.
  expect(keyboardOf(e2e.tg.last('editMessageCaption'))).toEqual([staticCallback.openMenu])
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('a bolt11 on the QR step drops the buttons and starts payment review', async () => {
  await enterCreateInvoiceAtQr()
  const qrMessageId = requiredInvoiceHostMessageId()
  credit(USER_A, 1000)
  const invoice = foreignInvoice()

  await expectDelta(e2e, () => e2e.send(privateText(invoice.bolt11)), {
    db: {conversations: {changed: 1}},
    telegram: [
      {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /Invoice review/},
    ],
  })

  expect(Number(e2e.tg.last('editMessageCaption')?.message_id)).toBe(qrMessageId)
  expect(keyboardOf(e2e.tg.last('editMessageCaption'))).toEqual([staticCallback.openMenu])
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(
    /Paying from your ZapGram wallet\. Confirm the payment/,
  )
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('text handed off from invoice review is not dm_unrecognized_text', async () => {
  const events = recordPosthog(e2e)
  await enterPayInvoiceAtReview()
  events.length = 0
  const text = 'handoff-marker-not-a-command'

  await e2e.send(privateText(text))

  expect(events.filter(item => item.event === 'dm_unrecognized_text')).toEqual([])
  expect(JSON.stringify(events)).not.toContain(text)
})

test('a pasted Pay click keeps the route name out of analytics and info logs', async () => {
  await e2e.dispose()
  e2e = await createE2E({env: {BOT_USERNAME: 'zap_gram_bot', LOG_LEVEL: 'info'}})
  await seedUser(e2e, {id: USER_A, username: 'user_a', firstName: 'User A'})
  const events = recordPosthog(e2e)
  await enterSendToUserAtUsername()
  const invoice = foreignInvoice()
  const pasted = privateText(invoice.bolt11)
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0]
  const backData = keyboardOf(e2e.tg.last('sendMessage'))[1]
  if (!payData || !backData) throw new Error('missing pasted-payment buttons')
  const payToken = payData.slice('pay-pasted:'.length)
  const backToken = backData.slice('pay-pasted-back:'.length)
  expect(payToken).toMatch(/^[0-9a-f]{16}$/)
  expect(backToken).toBe(payToken)

  events.length = 0
  e2e.logs.length = 0
  await e2e.send(payCallback(payData, requiredResultMessageId('sendMessage'), pasted))

  const click = events.find(item => item.event === 'callback_pay_pasted')
  expect(click?.properties?.callback_data).toBe('pay-pasted')
  const visible = JSON.stringify({events, logs: e2e.logs})
  expect(visible).not.toContain(payToken)
  expect(visible).not.toContain(invoice.bolt11)
  expect(visible).not.toContain(invoice.bolt11.toLowerCase())
  expect(visible).not.toContain(invoice.bolt11.slice(0, 12))
  expect(e2e.logs.some(log => log.callbackData === 'pay-pasted')).toBe(true)
  expect(e2e.logs.some(log => log.msg === 'dm_unrecognized_text capture failed')).toBe(false)
})

test('ordinary text on invoice review cancels payment and returns to Wallet', async () => {
  await enterPayInvoiceAtReview()
  const before = await snapshot(e2e)
  const cancellation = privateText('pay')

  await expectDelta(e2e, () => e2e.send(cancellation), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageText', to: USER_A, text: /Wallet/},
      {method: 'deleteMessage', to: USER_A},
    ],
  })

  expect(e2e.tg.last('deleteMessage')?.message_id).toBe(cancellation.message?.message_id)
  expectLedgerBalanced(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('a callback from another message deactivates the QR and starts its own flow', async () => {
  await enterCreateInvoiceAtQr()
  const qrMessageId = requiredInvoiceHostMessageId()

  await expectDelta(
    e2e,
    () => e2e.send(privateCallback(staticCallback.payInvoice, {messageId: qrMessageId + 1000})),
    {
      db: {conversations: {changed: 1}},
      telegram: [
        {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
        {method: 'editMessageText', to: USER_A, text: /Send or forward a message/},
      ],
    },
  )

  expect(Number(e2e.tg.last('editMessageCaption')?.message_id)).toBe(qrMessageId)
  expect(keyboardOf(e2e.tg.last('editMessageCaption'))).toEqual([staticCallback.openMenu])
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('paying an invoice then opening the wallet leaves the widget paid', async () => {
  await enterCreateInvoiceAtQr()
  const row = await onlyPendingInvoice()
  const payment = e2e.ln.state.payments.find(item => item.paymentHash === row.paymentHash)
  if (!payment) throw new Error('minted invoice missing from fake LNbits')
  payment.paid = true

  await e2e.jobs.pendingInvoices()
  expect(JSON.parse(String(e2e.tg.last('editMessageWidgetData')?.chat_data))).toMatchObject({
    s: 'paid',
    b: row.paymentRequest,
  })

  await expectDelta(e2e, () => e2e.send(privateCommand('/wallet')), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
      {method: 'sendRichMessage', to: USER_A, text: /Balance:/},
    ],
  })

  expect(e2e.tg.of('editMessageWidgetData')).toHaveLength(1)
  expect(JSON.parse(String(e2e.tg.last('editMessageWidgetData')?.chat_data)).s).toBe('paid')
  expectNoErrors(e2e.logs)
})

test('/wallet during memo input deactivates both memo prompts and keeps the invoice valid', async () => {
  await enterCreateInvoiceAtMemo()

  await expectDelta(e2e, () => e2e.send(privateCommand('/wallet')), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageCaption', to: USER_A, text: /Amount:/},
      {method: 'sendRichMessage', to: USER_A, text: /Balance:/},
    ],
  })

  // The invoice keeps living as the receipt — no "cancelled" annotation.
  expect(keyboardOf(e2e.tg.last('editMessageCaption'))).toEqual([staticCallback.openMenu])
  expect(await e2e.db.select().from(pendingInvoicesTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

const invalidCases: {
  label: string
  reach: () => Promise<void>
  input: () => Update
  error: RegExp
  correct: () => Promise<void>
}[] = [
  {
    label: 'a word where an amount belongs',
    reach: enterCreateInvoiceAtAmount,
    input: () => privateText('abc'),
    error: /Invalid amount of sats/,
    correct: () => e2e.send(privateText(String(AMOUNT))),
  },
  {
    label: 'an amount of zero',
    reach: enterCreateInvoiceAtAmount,
    input: () => privateText('0'),
    error: /Invalid amount of sats/,
    correct: () => e2e.send(privateText(String(AMOUNT))),
  },
  {
    label: 'a negative amount',
    reach: enterCreateInvoiceAtAmount,
    input: () => privateText('-5'),
    error: /Invalid amount of sats/,
    correct: () => e2e.send(privateText(String(AMOUNT))),
  },
  {
    label: 'an amount above the maximum',
    reach: enterCreateInvoiceAtAmount,
    input: () => privateText('100000001'),
    error: /Invalid amount of sats/,
    correct: () => e2e.send(privateText(String(AMOUNT))),
  },
  {
    label: 'a message with no invoice in it',
    reach: enterPayInvoiceAtInvoice,
    input: () => privateText('pay me back sometime'),
    error: /Invalid Lightning invoice/,
    correct: async () => {
      credit(USER_A, 1000)
      await e2e.send(privateText(foreignInvoice().bolt11))
    },
  },
  {
    label: 'a malformed bolt11 invoice',
    reach: enterPayInvoiceAtInvoice,
    input: () => privateText('lnbcnotavalidinvoice'),
    error: /Invalid Lightning invoice/,
    correct: async () => {
      credit(USER_A, 1000)
      await e2e.send(privateText(foreignInvoice().bolt11))
    },
  },
  {
    label: 'a username without its @',
    reach: enterSendToUserAtUsername,
    input: () => privateText('user_b'),
    error: /Invalid username/,
    correct: async () => {
      await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
      e2e.tg.reply('getChat', {
        id: USER_B,
        type: 'private',
        username: 'user_b',
        first_name: 'User B',
      })
      await e2e.send(privateText('@user_b'))
    },
  },
  {
    label: 'a username without a ZapGram wallet',
    reach: enterSendToUserAtUsername,
    input: () => privateText('@missing_user'),
    error: /doesn't have a ZapGram wallet/,
    correct: async () => {
      await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
      e2e.tg.reply('getChat', {
        id: USER_B,
        type: 'private',
        username: 'user_b',
        first_name: 'User B',
      })
      await e2e.send(privateText('@user_b'))
    },
  },
]

for (const {label, reach, input, error, correct} of invalidCases) {
  test(`${label} keeps the current prompt active and accepts a correction`, async () => {
    await reach()
    const promptMessageId = requiredPromptMessageId()
    const invalidInput = input()
    const mark = e2e.tg.calls.length

    await expectDelta(e2e, () => e2e.send(invalidInput), {
      db: {conversations: {changed: 1}},
      telegram: [{method: 'sendMessage', to: USER_A, text: error}],
    })

    expect(await e2e.db.select().from(conversationsTable)).toHaveLength(1)
    expect(keyboardOf(e2e.tg.last('sendMessage'))).toEqual([])
    expect(
      e2e.tg
        .of('sendMessage')
        .map(call => String(call.text))
        .join('\n'),
    ).not.toMatch(/Action canceled|<b>👛 Wallet/)
    const hintMessageId = e2e.tg.lastMessageId('sendMessage')
    const inputMessageId = invalidInput.message?.message_id
    if (hintMessageId === undefined || inputMessageId === undefined) {
      throw new Error('Expected an invalid input and its temporary hint')
    }
    await expectTempMessagesDeleted(mark, [inputMessageId, hintMessageId])
    expect(tempDeletedIdsSince(mark)).not.toContain(promptMessageId)

    await correct()

    expect(await e2e.db.select().from(conversationsTable)).toHaveLength(1)
    expectNoErrors(e2e.logs)
  })
}

test('a pasted invoice on the recipient step offers to pay and does not reset the wizard', async () => {
  await enterSendToUserAtUsername()
  const invoice = foreignInvoice()
  const pasted = `  Lightning:${invoice.bolt11.toUpperCase()}  `

  await e2e.send(privateText(pasted))

  const offer = e2e.tg.last('sendMessage')
  expect(String(offer?.text)).toMatch(/This is a Lightning invoice/)
  expect(String(offer?.text)).not.toMatch(/Invalid username/)
  const [payData, backData] = keyboardOf(offer)
  expect(payData).toMatch(/^pay-pasted:[0-9a-f]{16}$/)
  expect(backData).toMatch(/^pay-pasted-back:[0-9a-f]{16}$/)
  expect(await conversationNames()).toEqual(['sendingToUser'])
  expect(await conversationVersion()).toEqual([0, 1])

  const offerId = requiredResultMessageId('sendMessage')
  await e2e.send(privateCallback(backData ?? '', {messageId: offerId}))

  expect(await conversationNames()).toEqual(['sendingToUser'])
  expect(await conversationVersion()).toEqual([0, 1])
  await e2e.send(privateText('not-a-user'))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Invalid username/)
  expect(await conversationNames()).toEqual(['sendingToUser'])

  const againPaste = privateText(invoice.bolt11)
  await e2e.send(againPaste)
  const again = e2e.tg.last('sendMessage')
  const payAgain = keyboardOf(again)[0]
  credit(USER_A, 1000)
  await e2e.send(payCallback(payAgain ?? '', requiredResultMessageId('sendMessage'), againPaste))

  expect(joinedInvoiceText()).toMatch(/Paying from your ZapGram wallet/)
  expect(await conversationNames()).toEqual(['payingInvoice'])
  expect(await conversationVersion()).toEqual([0, 1])
  expectNoErrors(e2e.logs)
})

test('a Lightning address or LNURL on the recipient step offers to pay and can return to the step', async () => {
  await enterSendToUserAtUsername()

  await e2e.send(privateText('  Alice@GetAlby.com '))
  const addressNotice = e2e.tg.last('sendMessage')
  expect(String(addressNotice?.text)).toMatch(/Lightning address or LNURL/)
  expect(String(addressNotice?.text)).not.toMatch(/Invalid username/)
  expect(keyboardOf(addressNotice)).toHaveLength(2)
  expect(keyboardOf(addressNotice)[0]).toMatch(/^pay-pasted:/)
  expect(keyboardOf(addressNotice)[1]).toMatch(/^pay-pasted-back:/)
  expect(await conversationNames()).toEqual(['sendingToUser'])

  await e2e.send(privateText('LNURL1DP68GURN8GHJ7CTS'))
  const lnurlNotice = e2e.tg.last('sendMessage')
  expect(String(lnurlNotice?.text)).toMatch(/Lightning address or LNURL/)
  expect(keyboardOf(lnurlNotice)).toHaveLength(2)
  expect(keyboardOf(lnurlNotice)[0]).toMatch(/^pay-pasted:/)
  expect(keyboardOf(lnurlNotice)[1]).toMatch(/^pay-pasted-back:/)
  expect(await conversationNames()).toEqual(['sendingToUser'])
  expect(await conversationVersion()).toEqual([0, 1])

  const backData = keyboardOf(lnurlNotice)[1]
  await e2e.send(
    privateCallback(backData ?? '', {messageId: requiredResultMessageId('sendMessage')}),
  )
  await e2e.send(privateText('not-a-user'))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Invalid username/)
  expect(await conversationNames()).toEqual(['sendingToUser'])
  expectNoErrors(e2e.logs)
})

test('a pasted invoice on the amount step offers to pay instead of rejecting the amount', async () => {
  await enterSendToUserAtAmount()
  const invoice = foreignInvoice()

  await e2e.send(privateText(`lightning:${invoice.bolt11}`))

  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/This is a Lightning invoice/)
  expect(String(e2e.tg.last('sendMessage')?.text)).not.toMatch(/Invalid amount/)
  expect(await conversationNames()).toEqual(['sendingToUser'])

  const offer = e2e.tg.last('sendMessage')
  const backData = keyboardOf(offer)[1]
  await e2e.send(
    privateCallback(backData ?? '', {messageId: requiredResultMessageId('sendMessage')}),
  )
  await e2e.send(privateText('nope'))

  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Invalid amount/)
  expect(await conversationNames()).toEqual(['sendingToUser'])
  expect(await conversationVersion()).toEqual([0, 1])
  expectNoErrors(e2e.logs)
})

test('outside a wizard a lightning address offers Pay and a lightning: invoice still pays', async () => {
  await e2e.send(privateText('  bob@walletofsatoshi.com  '))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Lightning address or LNURL/)
  expect(keyboardOf(e2e.tg.last('sendMessage'))).toHaveLength(1)
  expect(keyboardOf(e2e.tg.last('sendMessage'))[0]).toMatch(/^pay-pasted:/)
  expect(keyboardOf(e2e.tg.last('sendMessage'))).not.toContain(
    expect.stringMatching(/^pay-pasted-back:/),
  )
  expect(String(e2e.tg.last('sendMessage')?.text)).not.toMatch(/This is a Lightning wallet/)

  await e2e.send(privateText('LNURL1DP68GURN8GHJ7CTS'))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Lightning address or LNURL/)
  expect(keyboardOf(e2e.tg.last('sendMessage'))).toHaveLength(1)
  expect(keyboardOf(e2e.tg.last('sendMessage'))[0]).toMatch(/^pay-pasted:/)

  credit(USER_A, 1000)
  const invoice = foreignInvoice()
  await e2e.send(privateText(`LIGHTNING:${invoice.bolt11.toUpperCase()}`))
  expect(joinedInvoiceText()).toMatch(/Invoice review/)
  expect(keyboardOf(e2e.tg.last('sendMessage'))).not.toContain(
    expect.stringMatching(/^pay-pasted:/),
  )
  expect(await conversationNames()).toEqual(['payingInvoice'])
  expectNoErrors(e2e.logs)
})

test('Pay on an undecodable invoice drops the offer and the step buttons', async () => {
  await enterSendToUserAtUsername()
  const promptId = requiredPromptMessageId()
  const pasted = privateText('lnbcnotavalidinvoice')
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0]
  const offerId = requiredResultMessageId('sendMessage')

  await e2e.send(payCallback(payData ?? '', offerId, pasted))

  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Invalid Lightning invoice/)
  expect(editedPromptText(promptId)).toMatch(/Action canceled/)
  expect(editedPromptKeyboard(promptId)).toEqual([])
  expect(deletedMessageIds()).toContain(offerId)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('Pay on an unaffordable invoice drops the offer and the step buttons', async () => {
  await enterSendToUserAtUsername()
  const promptId = requiredPromptMessageId()
  const pasted = privateText(foreignInvoice().bolt11)
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0]
  const offerId = requiredResultMessageId('sendMessage')

  await e2e.send(payCallback(payData ?? '', offerId, pasted))

  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Insufficient funds/)
  expect(editedPromptText(promptId)).toMatch(/Action canceled/)
  expect(editedPromptKeyboard(promptId)).toEqual([])
  expect(deletedMessageIds()).toContain(offerId)
  await expectNoConversations(e2e.db)
  expect(errorMessages()).toEqual(['Bot error'])
})

test('Pay still opens the invoice after the process restarts', async () => {
  await e2e.dispose()
  e2e = await createE2E({
    mode: 'file',
    env: {BOT_USERNAME: 'zap_gram_bot'},
  })
  await enterSendToUserAtUsername()
  const invoice = foreignInvoice()
  const pasted = privateText(`  Lightning:${invoice.bolt11.toUpperCase()}  `)
  await e2e.send(pasted)

  const offer = e2e.tg.last('sendMessage')
  expect(offer?.reply_parameters).toEqual({
    message_id: pasted.message?.message_id,
    allow_sending_without_reply: true,
  })
  const payData = keyboardOf(offer)[0]
  const offerId = requiredResultMessageId('sendMessage')
  credit(USER_A, 1000)
  // New process, same database and the same Telegram. The invoice is only in the reply.
  await e2e.restart()
  await e2e.send(payCallback(payData ?? '', offerId, pasted))

  expect(joinedInvoiceText()).toMatch(/Paying from your ZapGram wallet/)
  expect(await conversationNames()).toEqual(['payingInvoice'])
  const pastedId = pasted.message?.message_id
  if (pastedId === undefined) throw new Error('pasted invoice has no message id')
  expect(deletedMessageIds()).toContain(pastedId)
  expectNoErrors(e2e.logs)
})

test('two Pay clicks at once open the invoice once', async () => {
  await enterSendToUserAtUsername()
  credit(USER_A, 1000)
  const invoice = foreignInvoice()
  const pasted = privateText(invoice.bolt11)
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0] ?? ''
  const offerId = requiredResultMessageId('sendMessage')

  await Promise.all([
    e2e.send(payCallback(payData, offerId, pasted)),
    e2e.send(payCallback(payData, offerId, pasted)),
  ])

  const reviews = e2e.tg
    .of('sendMessage')
    .map(call => String(call.text))
    .filter(text => /Paying from your ZapGram wallet/.test(text))
  expect(reviews).toHaveLength(1)
  expect(
    e2e.tg.of('answerCallbackQuery').some(call => /no longer active/.test(String(call.text ?? ''))),
  ).toBe(true)
  expect(await conversationNames()).toEqual(['payingInvoice'])
  expectNoErrors(e2e.logs)
})

for (const failure of [
  {
    label: '429',
    arm: () =>
      e2e.tg.fail('deleteMessage', {
        error_code: 429,
        description: 'Too Many Requests: retry after 1',
        retry_after: 1,
      }),
  },
  {
    label: '500',
    arm: () =>
      e2e.tg.fail('deleteMessage', {error_code: 500, description: 'Internal Server Error'}),
  },
  {
    label: 'network',
    arm: () => e2e.tg.raw('deleteMessage', 502, ''),
  },
  {
    label: "message can't be deleted",
    arm: () =>
      e2e.tg.fail('deleteMessage', {
        error_code: 400,
        description: "Bad Request: message can't be deleted",
      }),
  },
  {
    label: 'unreadable response',
    arm: () => e2e.tg.raw('deleteMessage', 200, 'not-json'),
  },
]) {
  test(`Pay keeps the step when deleteMessage fails with ${failure.label}`, async () => {
    await enterSendToUserAtUsername()
    credit(USER_A, 1000)
    const promptId = requiredPromptMessageId()
    const invoice = foreignInvoice()
    const pasted = privateText(invoice.bolt11)
    await e2e.send(pasted)
    const payData = keyboardOf(e2e.tg.last('sendMessage'))[0] ?? ''
    const offerId = requiredResultMessageId('sendMessage')
    failure.arm()

    await e2e.send(payCallback(payData, offerId, pasted))

    expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
    expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/Try again/)
    expect(editedPromptText(promptId)).not.toMatch(/Action canceled/)
    expect(keyboardOf(editedPrompt(promptId))).toContain('cancel')
    expect(await conversationNames()).toEqual(['sendingToUser'])

    await e2e.send(payCallback(payData, offerId, pasted))

    expect(joinedInvoiceText()).toMatch(/Paying from your ZapGram wallet/)
    expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
    expect(await conversationNames()).toEqual(['payingInvoice'])

    await e2e.send(payCallback(payData, offerId, pasted))

    expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
    expect(outgoingBolt11(invoice.bolt11)).toHaveLength(0)
    expectNoErrors(e2e.logs)
  })
}

test('a failed callback answer after the offer is deleted still opens payment once', async () => {
  await enterSendToUserAtUsername()
  credit(USER_A, 1000)
  const invoice = foreignInvoice()
  const pasted = privateText(invoice.bolt11)
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0] ?? ''
  const offerId = requiredResultMessageId('sendMessage')
  e2e.tg.fail('answerCallbackQuery', {
    error_code: 400,
    description: 'Bad Request: query is too old',
  })

  await e2e.send(payCallback(payData, offerId, pasted))

  expect(joinedInvoiceText()).toMatch(/Paying from your ZapGram wallet/)
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
  expect(joinedInvoiceText()).not.toMatch(/no longer active/)
  expect(await conversationNames()).toEqual(['payingInvoice'])

  await e2e.send(payCallback(payData, offerId, pasted))

  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
  expect(
    e2e.tg
      .of('sendMessage')
      .map(call => String(call.text))
      .filter(text => /Paying from your ZapGram wallet/.test(text)),
  ).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('an email is stored as the invoice description', async () => {
  await enterCreateInvoiceAtMemo()
  await e2e.send(privateText('shop@example.com'))

  expect(lastInvoiceMemo()).toContain('shop@example.com')
  expect(lastInvoiceCaption()).toContain('shop@example.com')
  expect(joinedInvoiceText()).not.toMatch(
    /isn't supported yet|This is a Lightning invoice|Lightning address or LNURL/,
  )
  expectNoErrors(e2e.logs)
})

test('Pay then confirm sends one payment, and Pay again sends none', async () => {
  await enterSendToUserAtUsername()
  credit(USER_A, 1000)
  const invoice = foreignInvoice()
  const pasted = privateText(invoice.bolt11)
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0] ?? ''
  const offerId = requiredResultMessageId('sendMessage')
  const before = await snapshot(e2e)
  expect(outgoingBolt11(invoice.bolt11)).toHaveLength(0)

  await e2e.send(payCallback(payData, offerId, pasted))

  expect(joinedInvoiceText()).toMatch(/Paying from your ZapGram wallet/)
  expect(outgoingBolt11(invoice.bolt11)).toHaveLength(0)
  const pastedId = pasted.message?.message_id
  if (pastedId === undefined) throw new Error('pasted invoice has no message id')
  expect(deletedMessageIds()).toContain(pastedId)
  expect(deletedMessageIds()).toContain(offerId)
  // The review is a new message. The step prompt was edited to "canceled" first,
  // so the usual "last edited prompt" is not this screen.
  const reviewId = requiredResultMessageId('sendMessage')

  await e2e.send(confirmWalletOn(reviewId))

  expect(outgoingBolt11(invoice.bolt11)).toHaveLength(1)
  expect(outgoingBolt11(invoice.bolt11)[0]?.amountMsat).toBe(FOREIGN_SATS * 1000)
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(1)

  await e2e.send(payCallback(payData, offerId, pasted))

  expect(outgoingBolt11(invoice.bolt11)).toHaveLength(1)
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(1)
  expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/no longer active/)
  expectLedgerBalanced(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('Pay on the wallet screen switches to the pasted invoice', async () => {
  credit(USER_A, 5000)
  const first = foreignInvoice()
  await e2e.send(privateText(first.bolt11))
  expect(joinedInvoiceText()).toMatch(/issued elsewhere/)

  const master = e2e.ln.state.walletByApiKey(e2e.container.config.LNBITS_ADMIN_KEY)
  if (!master) throw new Error('Fake LNbits master wallet not found')
  const second = e2e.ln.state.createInvoice({
    wallet: master,
    sats: 250,
    memo: 'invoice B',
    expirySec: 3600,
  })
  const pasted = privateText(second.bolt11)
  await e2e.send(pasted)
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0] ?? ''
  const offerId = requiredResultMessageId('sendMessage')

  await e2e.send(payCallback(payData, offerId, pasted))

  expect(joinedInvoiceText()).toMatch(/invoice B/)
  expect(joinedInvoiceText()).toMatch(/250 sats/)
  expect(await conversationNames()).toEqual(['payingInvoice'])
  expect(outgoingBolt11(second.bolt11)).toHaveLength(0)
  const reviewId = requiredResultMessageId('sendMessage')

  await e2e.send(confirmWalletOn(reviewId))

  expect(outgoingBolt11(second.bolt11)).toHaveLength(1)
  expect(outgoingBolt11(first.bolt11)).toHaveLength(0)
  expectNoErrors(e2e.logs)
})

test('an old Pay button inside a wizard answers with a toast', async () => {
  await enterSendToUserAtUsername()
  await e2e.send(privateCallback('pay-pasted:0123456789abcdef', {messageId: 999_999}))

  expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/no longer active/)
  expect(await conversationNames()).toEqual(['sendingToUser'])
  expectNoErrors(e2e.logs)
})

test('Pay without the invoice message stays on the step and explains', async () => {
  await enterSendToUserAtUsername()
  await e2e.send(privateText('lnbc1pabcdef'))
  const payData = keyboardOf(e2e.tg.last('sendMessage'))[0]
  const offerId = requiredResultMessageId('sendMessage')

  await e2e.send(privateCallback(payData ?? '', {messageId: offerId}))

  expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/invoice message is gone/)
  expect(await conversationNames()).toEqual(['sendingToUser'])
  expectNoErrors(e2e.logs)
})

async function conversationNames(): Promise<string[]> {
  const rows = await e2e.db.select().from(conversationsTable)
  expect(rows).toHaveLength(1)
  const state = rows[0]?.state
  if (!state || typeof state !== 'object') throw new Error('conversation state missing')
  return Object.keys(state)
}

async function conversationVersion(): Promise<unknown> {
  const rows = await e2e.db.select().from(conversationsTable)
  return rows[0]?.version
}

function payCallback(data: string, offerId: number, pasted: TestUpdate): TestUpdate {
  const update = privateCallback(data, {messageId: offerId})
  const message = update.callback_query?.message
  const source = pasted.message
  if (!message || !source?.text) throw new Error('pay callback is missing its invoice reply')
  Object.assign(message, {
    reply_to_message: {
      message_id: source.message_id,
      date: source.date,
      text: source.text,
      from: source.from,
      chat: source.chat,
    },
  })
  return update
}

function requiredResultMessageId(method: string): number {
  const messageId = e2e.tg.lastMessageId(method)
  if (messageId === undefined) throw new Error(`No ${method} result`)
  return messageId
}

function editedPromptText(messageId: number): string {
  return String(editedPrompt(messageId)?.text ?? '')
}

function editedPromptKeyboard(messageId: number): string[] {
  return keyboardOf(editedPrompt(messageId))
}

function editedPrompt(messageId: number): Record<string, unknown> | undefined {
  for (let index = e2e.tg.calls.length - 1; index >= 0; index--) {
    const call = e2e.tg.calls[index]
    if (call?.method === 'editMessageText' && Number(call.payload.message_id) === messageId) {
      return call.payload
    }
  }
  return undefined
}

function outgoingBolt11(bolt11: string) {
  return e2e.ln.state.payments.filter(payment => payment.out && payment.bolt11 === bolt11)
}

function deletedMessageIds(): number[] {
  return e2e.tg.of('deleteMessage').map(payload => Number(payload.message_id))
}

function joinedInvoiceText(): string {
  return e2e.tg.calls.map(call => String(call.payload.text ?? '')).join('\n')
}

async function expectTempMessagesDeleted(mark: number, messageIds: number[]): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const deleted = tempDeletedIdsSince(mark)
    if (messageIds.every(messageId => deleted.includes(messageId))) return
    await Bun.sleep(5)
  }
  throw new Error('The temporary input and hint were never deleted')
}

function tempDeletedIdsSince(mark: number): unknown[] {
  return e2e.tg.calls
    .slice(mark)
    .filter(call => call.method === 'deleteMessages')
    .flatMap(call => (Array.isArray(call.payload.message_ids) ? call.payload.message_ids : []))
}

test('a custom message can be corrected after invalid media and excessive length', async () => {
  await enterCustomMessageAtRussian()
  await e2e.send(privatePhoto())
  await e2e.send(privateText('x'.repeat(1001)))

  await expectDelta(e2e, () => e2e.send(privateText('Привет')), {
    db: {chats: {changed: 1}, conversations: {removed: 1}},
    telegram: [
      {method: 'deleteMessages', to: USER_A},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /RU custom message has been updated/},
      {method: 'sendMessage', to: USER_A, text: /Join request message/},
    ],
  })
  expect(await e2e.container.chats.getOrThrow(CHAT_GROUP)).toMatchObject({
    customMessageRu: 'Привет',
    customMessageEn: 'Keep English',
  })
  expectNoErrors(e2e.logs)
})

// --- Living alongside the rest of the bot ---

// docs/known-issues.md — every conversation is installed above every command, so /wallet
// always cancels the active conversation (uniform rule; no registration-order asymmetry).
test('/wallet cancels creatingInvoice waiting for an amount', async () => {
  await enterCreateInvoiceAtAmount()

  await expectDelta(e2e, () => e2e.send(privateCommand('/wallet')), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageText', to: USER_A, text: /Action canceled/},
      {method: 'sendRichMessage', to: USER_A, text: /Balance:/},
    ],
  })
  expectNoErrors(e2e.logs)
})

test('/wallet cancels connectingNWC waiting for a URL', async () => {
  await enterConnectNwcAtUrl()

  await expectDelta(e2e, () => e2e.send(privateCommand('/wallet')), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageText', to: USER_A, text: /Action canceled/},
      {method: 'sendRichMessage', to: USER_A, text: /Balance:/},
    ],
  })
  expectNoErrors(e2e.logs)
})

test('/help interrupts a number step and opens Help without a validation error', async () => {
  await enterChangePriceAtPrice()

  await expectDelta(e2e, () => e2e.send(privateCommand('/help')), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageText', to: USER_A, text: /Action canceled/},
      {method: 'sendRichMessage', to: USER_A, text: /Bitcoin/},
    ],
  })

  expect(
    e2e.tg
      .of('sendMessage')
      .map(call => String(call.text))
      .join('\n'),
  ).not.toMatch(/Invalid amount of sats/)
  expectNoErrors(e2e.logs)
})

test('the paid-chats menu action interrupts a callback-only review and opens the chat list', async () => {
  await enterPayInvoiceAtReview()
  const before = await snapshot(e2e)

  await expectDelta(e2e, () => e2e.send(privateCallback(chatsPageRoute.build({page: 1}))), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageText', to: USER_A, text: /Action canceled/},
      {method: 'editMessageText', to: USER_A, text: /<b>👥 Chats<\/b>/},
    ],
  })

  expectLedgerBalanced(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('an action callback from another message interrupts the flow and shows its own feedback', async () => {
  await enterCreateInvoiceAtAmount()
  const promptMessageId = requiredPromptMessageId()

  await expectDelta(
    e2e,
    () =>
      e2e.send(
        privateCallback(donationPercentRoute.build({percent: 10}), {
          messageId: promptMessageId + 1000,
        }),
      ),
    {
      db: {users: {changed: 1}, conversations: {removed: 1}},
      telegram: [
        {method: 'editMessageText', to: USER_A, text: /Action canceled/},
        {method: 'editMessageText', to: USER_A, text: /Auto %/},
        {method: 'answerCallbackQuery', text: /10%/},
      ],
    },
  )

  expect((await e2e.container.users.findById(USER_A))?.donationPercent).toBe(10)
  expectNoErrors(e2e.logs)
})

test('an unknown callback interrupts the flow, reaches fallback and closes its spinner', async () => {
  await enterCreateInvoiceAtAmount()
  const promptMessageId = requiredPromptMessageId()

  await expectDelta(
    e2e,
    () => e2e.send(privateCallback('no-such-route', {messageId: promptMessageId + 1000})),
    {
      db: {conversations: {removed: 1}},
      telegram: [
        {method: 'editMessageText', to: USER_A, text: /Action canceled/},
        {method: 'deleteMessage', to: USER_A},
        {method: 'answerCallbackQuery', text: /Unknown button/},
      ],
    },
  )

  expectNoErrors(e2e.logs)
})

test('a stale Cancel interrupts the current flow and terminal Cancel opens Wallet', async () => {
  await enterCreateInvoiceAtAmount()
  const promptMessageId = requiredPromptMessageId()

  await expectDelta(
    e2e,
    () => e2e.send(privateCallback(staticCallback.cancel, {messageId: promptMessageId + 1000})),
    {
      db: {conversations: {removed: 1}},
      telegram: [
        {method: 'editMessageText', to: USER_A, text: /Action canceled/},
        {method: 'sendRichMessage', to: USER_A, text: /Wallet/},
      ],
    },
  )

  expectNoErrors(e2e.logs)
})

test('prompt edit failure does not block Help or leave a conversation row', async () => {
  await enterCreateInvoiceAtAmount()
  const promptMessageId = requiredPromptMessageId()
  e2e.tg.fail('editMessageText', {
    error_code: 400,
    description: 'Bad Request: message to edit not found',
  })

  await e2e.send(privateCommand('/help'))

  await expectNoConversations(e2e.db)
  expect(e2e.tg.of('editMessageText')[0]).toMatchObject({message_id: promptMessageId})
  expect(e2e.tg.of('editMessageReplyMarkup')[0]).toMatchObject({message_id: promptMessageId})
  const messages = e2e.tg.of('sendMessage').map(call => String(call.text))
  expect(messages.some(text => /Previous action canceled/.test(text))).toBe(false)
  const richMessages = e2e.tg
    .of('sendRichMessage')
    .map(call => String((call.rich_message as {html?: string} | undefined)?.html))
  expect(richMessages.some(text => /Bitcoin/.test(text))).toBe(true)
  expectNoErrors(e2e.logs)
})

test('a persisted text prompt keeps its message ID when interrupted after restart', async () => {
  await e2e.dispose()
  e2e = await createE2E({
    mode: 'file',
    env: {BOT_USERNAME: 'zap_gram_bot'},
  })
  await enterCreateInvoiceAtAmount()
  const promptMessageId = requiredPromptMessageId()

  await e2e.restart()
  await e2e.send(privateCommand('/wallet'))

  await expectNoConversations(e2e.db)
  expect(e2e.tg.last('editMessageText')).toMatchObject({message_id: promptMessageId})
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Action canceled/)
  expect(richHtmlOf(e2e.tg.last('sendRichMessage'))).toMatch(/Wallet/)
  expectNoErrors(e2e.logs)
})

test('starting another conversation cancels the one in progress', async () => {
  await enterCreateInvoiceAtAmount()
  const oldPromptId = requiredPromptMessageId()

  await expectDelta(
    e2e,
    () => e2e.send(privateCallback(staticCallback.payInvoice, {messageId: oldPromptId + 1000})),
    {
      db: {conversations: {changed: 1}},
      telegram: [
        {method: 'editMessageText', to: USER_A, text: /Action canceled/},
        {method: 'editMessageText', to: USER_A, text: /Send or forward a message/},
      ],
    },
  )

  expect(await e2e.db.select().from(conversationsTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('cancel outside a conversation just re-renders the wallet', async () => {
  await expectDelta(e2e, () => e2e.send(privateCallback(staticCallback.cancel)), {
    telegram: [{method: 'sendRichMessage', to: USER_A, text: /Balance:/}],
  })

  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

// --- Reaching a step ---

async function enterCreateInvoiceAtAmount(): Promise<void> {
  await e2e.send(privateCallback(staticCallback.createInvoice))
}

async function enterCreateInvoiceAtQr(): Promise<void> {
  await enterCreateInvoiceAtAmount()
  await e2e.send(privateText(String(AMOUNT)))
}

async function enterCreateInvoiceAtMemo(): Promise<void> {
  await enterCreateInvoiceAtQr()
  await openMemoPrompt()
}

async function openMemoPrompt(): Promise<void> {
  const messageId = requiredInvoiceHostMessageId()
  await e2e.send(privateCallback(staticCallback.addInvoiceMemo, {messageId}))
}

async function enterPayInvoiceAtInvoice(): Promise<void> {
  await e2e.send(privateCallback(staticCallback.payInvoice))
}

async function enterPayInvoiceAtReview(): Promise<void> {
  credit(USER_A, 1000)
  await e2e.send(privateText(foreignInvoice().bolt11))
}

async function enterConnectNwcAtUrl(): Promise<void> {
  await e2e.send(privateCallback(staticCallback.connectNwc))
}

async function enterSendToUserAtUsername(): Promise<void> {
  await e2e.send(privateCallback(staticCallback.sendToUser))
}

async function enterSendToUserAtAmount(): Promise<void> {
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  // `waitForUser` cross-checks the stored username against Telegram before accepting it, and the
  // fake's default getChat answers with a username of its own.
  e2e.tg.reply('getChat', {id: USER_B, type: 'private', username: 'user_b', first_name: 'User B'})
  await enterSendToUserAtUsername()
  await e2e.send(privateText('@user_b'))
}

async function enterChangePriceAtPrice(): Promise<void> {
  await seedChat(e2e, {id: CHAT_GROUP, ownerId: USER_A, status: 'active'})
  await e2e.send(privateCallback(`chat:${CHAT_GROUP}:change-price`))
}

async function enterCustomMessageAtRussian(): Promise<void> {
  await enterCustomMessage('ru')
}

async function enterCustomMessageAtEnglish(): Promise<void> {
  await enterCustomMessage('en')
}

async function enterCustomMessage(locale: 'ru' | 'en'): Promise<void> {
  await seedChat(e2e, {
    id: CHAT_GROUP,
    ownerId: USER_A,
    status: 'active',
    customMessageEn: 'Keep English',
  })
  await e2e.send(privateCallback(chatCustomMessageEditRoute.build({chatId: CHAT_GROUP, locale})))
}

// --- Reading the world ---

function foreignInvoice() {
  const master = e2e.ln.state.walletByApiKey(e2e.container.config.LNBITS_ADMIN_KEY)
  if (!master) throw new Error('Fake LNbits master wallet not found')
  return e2e.ln.state.createInvoice({
    wallet: master,
    sats: FOREIGN_SATS,
    memo: 'issued elsewhere',
    expirySec: 3600,
  })
}

/** An invoice USER_B is waiting to be paid, so paying it exercises the pending-invoice branch. */
async function seedRecipientInvoice() {
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  return seedPendingInvoice(e2e, {userId: USER_B, sats: PENDING_SATS})
}

function walletOf(userId: number) {
  const lnUser = e2e.ln.state.ensureUser(String(userId))
  const wallet = e2e.ln.state.walletsOfUser(lnUser.id)[0]
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  return wallet
}

function credit(userId: number, sats: number): void {
  e2e.ln.state.credit(walletOf(userId).id, sats * 1000)
}

/** The wallet picker button that now both chooses the rail and pays. */
function confirmWallet(): Update {
  return confirmWalletOn(requiredPromptMessageId())
}

function confirmWalletOn(messageId: number): Update {
  let data: string | undefined
  for (const call of e2e.tg.calls) {
    if (call.method !== 'editMessageText' && call.method !== 'sendMessage') continue
    const button = keyboardOf(call.payload).find(item => item.startsWith('internal:'))
    if (button) data = button
  }
  if (!data) throw new Error('Expected the invoice confirm')
  return privateCallback(data, {messageId})
}

function plainCallbacks(payload: Record<string, unknown> | undefined): string[] {
  return keyboardOf(payload).map(data => data.replace(/^(internal|nwc):.+$/, '$1'))
}

function keyboardOf(payload: Record<string, unknown> | undefined): string[] {
  const markup = payload?.reply_markup as {inline_keyboard?: {callback_data?: string}[][]}
  return (markup?.inline_keyboard ?? []).flat().flatMap(button => button.callback_data ?? [])
}

function richHtmlOf(payload: Record<string, unknown> | undefined): string {
  const richMessage = payload?.rich_message
  if (!richMessage || typeof richMessage !== 'object' || Array.isArray(richMessage)) return ''
  return String(Reflect.get(richMessage, 'html') ?? '')
}

function requiredPromptMessageId(): number {
  const edited = e2e.tg.lastMessageId('editMessageText')
  if (edited !== undefined) return edited
  const messageId = e2e.tg.lastMessageId('sendMessage')
  if (messageId === undefined) throw new Error('Expected an outbound text prompt message ID')
  return messageId
}

function requiredInvoiceHostMessageId(): number {
  const messageId =
    e2e.tg.lastMessageId('sendWidget') ??
    e2e.tg.lastMessageId('editMessageMedia') ??
    e2e.tg.lastMessageId('editMessageText')
  if (messageId === undefined) throw new Error('Expected an outbound invoice host message ID')
  return messageId
}

function lastInvoiceCaption(): string {
  const widgetCaption =
    e2e.tg.last('editMessageCaption')?.caption ?? e2e.tg.last('sendWidget')?.caption
  if (typeof widgetCaption === 'string') return widgetCaption
  const media = e2e.tg.last('editMessageMedia')?.media
  if (!media || typeof media !== 'object' || Array.isArray(media)) return ''
  return String(Reflect.get(media, 'caption') ?? '')
}

function lnPathsSince(mark: number): string[] {
  return e2e.ln.requests.slice(mark).map(request => `${request.method} ${request.path}`)
}

function lastInvoiceMemo(): string | undefined {
  return e2e.ln.state.payments.at(-1)?.memo
}

async function onlyPendingInvoice() {
  const rows = await e2e.db.select().from(pendingInvoicesTable)
  const row = rows[0]
  if (rows.length !== 1 || !row) throw new Error(`Expected one pending invoice, got ${rows.length}`)
  return row
}

function hoursFromNow(date: Date | null): number {
  if (!date) throw new Error('Expected an expiry date')
  return (date.getTime() - Date.now()) / (60 * 60 * 1000)
}

function bodyOutFalse(body: unknown): boolean {
  return Boolean(body && typeof body === 'object' && Reflect.get(body, 'out') === false)
}

function errorMessages(): string[] {
  return e2e.logs
    .filter(log => log.level === 'error' || log.level === 50)
    .map(log => String(log.msg ?? ''))
}

/** A private message with no text at all, which every text step has to refuse. */
function privatePhoto(): Update {
  const update = privateText('')
  const message = update.message
  if (!message) throw new Error('privatePhoto did not create a message')
  Reflect.deleteProperty(message, 'text')
  Object.assign(message, {
    photo: [
      {file_id: 'photo-large', file_unique_id: 'photo-large-unique', width: 320, height: 320},
    ],
  })
  return update
}

test('a 201 pending BOLT11 payment shows checking without a receipt or donation', async () => {
  credit(USER_A, 1_000)
  await e2e.container.users.update(USER_A, {donationPercent: 10, donationScope: 'all'})
  const invoice = foreignInvoice()
  await e2e.send(privateText(invoice.bolt11))
  e2e.ln.state.pendingNextPay = true
  await e2e.send(confirmWallet())
  const screen = String(e2e.tg.last('editMessageText')?.text)
  expect(screen).toMatch(/still being checked/)
  expect(screen).toMatch(/wallet history/)
  expect(screen).toMatch(/Do not pay again/)
  expect(screen).not.toMatch(/Invoice paid/)
  expect(e2e.logs.some(record => record.msg === 'Lightning invoice paid')).toBe(false)
  expect(await e2e.container.donations.findByPaymentHash(invoice.paymentHash)).toBeUndefined()
  expectPayoutsExactly(e2e.ln, {toWallet: 'master', sats: FOREIGN_SATS, times: 0})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(1)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('BOLT11 replay after expiry reaches the same confirmation and refuses pay', async () => {
  credit(USER_A, 1_000)
  const invoice = mintInvoice({
    sats: FOREIGN_SATS,
    description: 'expires during review',
    expirySec: 2,
  })
  await e2e.send(privateText(invoice.bolt11))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Confirm the payment/)
  const confirm = confirmWallet()
  await Bun.sleep(2_500)
  await e2e.send(confirm)
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Invoice expired/)
  expect(
    e2e.ln.requests.filter(
      request =>
        request.method === 'POST' &&
        request.path === '/api/v1/payments' &&
        request.body &&
        Reflect.get(request.body, 'out') === true,
    ),
  ).toHaveLength(0)
  expectPayoutsExactly(e2e.ln, {toWallet: 'master', sats: FOREIGN_SATS, times: 0})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
}, 15_000)
