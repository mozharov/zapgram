import {afterEach, beforeEach, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {conversationsTable, dmTransfersTable, usersTable} from '@infra/db/schema.js'
import {creatingInvoice} from '@modules/invoices/telegram/conversations/creating-invoice.js'
import {recoverDmTransfers} from '@modules/tipping/jobs/recover-dm-transfers.js'
import {staticCallback} from '@telegram/callback-data.js'
import {translate} from '@telegram/i18n/i18n.js'
import {encode, toWords} from 'bech32'
import {expectNoConversations, expectNoErrors, expectPayoutsExactly} from '../asserts.js'
import {USER_A, USER_B} from '../fixtures/ids.js'

const USER_C = 100004

import {seedUser} from '../fixtures/seed.js'
import {privateCallback, privateCommand, privateText, type TestUpdate} from '../fixtures/updates.js'
import {createE2E, type E2E} from '../harness.js'
import {capturesOf, recordPosthog} from '../record-posthog.js'
import {expectLedgerBalanced, snapshot} from '../state.js'
import {scenarioCoverage} from './coverage.js'

export const COVERS = scenarioCoverage['send-payment']

/**
 * One Send prompt. Payment engines stay separate; nothing moves before confirm.
 * `@username` outside this wizard is ordinary text.
 */

const AMOUNT = 30

let e2e: E2E

beforeEach(async () => {
  e2e = await createE2E()
  await seedUser(e2e, {id: USER_A, username: 'user_a', firstName: 'User A'})
})

afterEach(async () => {
  server?.stop()
  server = undefined
  await e2e.dispose()
})

test('an existing user is paid only after confirm, and cancel pays nothing', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  const before = await snapshot(e2e)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))

  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Nothing is sent until you confirm/)
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/@user_b/)
  expect(outgoing()).toHaveLength(0)
  const confirmId = requiredMessageId()

  await e2e.send(privateCallback(staticCallback.cancel, {messageId: confirmId}))
  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(/Wallet/)
  expect(outgoing()).toHaveLength(0)
  await expectNoConversations(e2e.db)
  expectLedgerBalanced(before, await snapshot(e2e))

  replyRecipient()
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  await e2e.send(confirm())

  expect(outgoing()).toHaveLength(1)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  expectLedgerBalanced(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('a VoidWallet pause releases the DM pair and a new send succeeds after recovery', async () => {
  await seedRecipient()
  await e2e.container.users.update(USER_A, {donationPercent: 0})
  credit(USER_A, 1_000)
  const before = await snapshot(e2e)
  e2e.ln.state.fundingSource = 'VoidWallet'
  await e2e.container.outgoingLiquidity?.check({refresh: true})

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  await e2e.send(confirm())

  expect(joinedText()).toContain(translate('error.send-paused', 'en'))
  expect(joinedText()).not.toContain('This confirmation is still being checked')
  expect(outgoing()).toHaveLength(0)
  const [paused] = await e2e.db.select().from(dmTransfersTable)
  expect(paused).toMatchObject({phase: 'abandoned', senderNotified: true})
  expect(await e2e.container.dmTransfers.listActionable(10, 0)).toEqual([])
  await expectNoConversations(e2e.db)
  expect((await snapshot(e2e)).lnbits.wallets).toEqual(before.lnbits.wallets)

  e2e.ln.state.fundingSource = 'NWCWallet'
  await e2e.container.outgoingLiquidity?.check({refresh: true})
  replyRecipient()
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  await e2e.send(confirm())

  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(/You sent/)
  const rows = await e2e.db.select().from(dmTransfersTable)
  expect(rows.map(row => row.phase).sort()).toEqual(['abandoned', 'settled'])
  expect(outgoing()).toHaveLength(1)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  expectPayoutsExactly(e2e.ln, {toWallet: '100001 wallet', sats: AMOUNT, times: 0})
  expectLedgerBalanced(before, await snapshot(e2e))
  await expectNoConversations(e2e.db)
})

test('text on the confirm screen waits for the button and does not pay', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  const confirmId = requiredMessageId()

  await e2e.send(privateText('yes'))

  expect(outgoing()).toHaveLength(0)
  expect(joinedText()).toMatch(/Use the buttons/)
  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(/Nothing is sent until you confirm/)
  expect(await conversationNames()).toEqual(['sendingPayment'])

  await e2e.send(confirm(confirmId))

  expect(outgoing()).toHaveLength(1)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 1})
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('a finished username send does not take another username or cover the receipt', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  await e2e.send(confirm())

  const receiptId = requiredMessageId()
  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(/You sent/)
  await expectNoConversations(e2e.db)

  await e2e.send(privateText('@user_b'))
  expect(outgoing()).toHaveLength(1)

  await e2e.send(privateCallback(staticCallback.openMenu, {messageId: receiptId}))

  const receiptEdits = e2e.tg
    .of('editMessageText')
    .filter(call => Number(call.message_id) === receiptId)
  expect(visibleHtml(receiptEdits.at(-1))).toMatch(/You sent/)
  expect(e2e.tg.isDeleted(USER_A, receiptId)).toBe(false)
  expect(outgoing()).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('a second confirm and a confirm after restart pay once', async () => {
  await e2e.dispose()
  e2e = await createE2E({mode: 'file'})
  await seedUser(e2e, {id: USER_A, username: 'user_a', firstName: 'User A'})
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  const confirmId = requiredMessageId()
  expect(outgoing()).toHaveLength(0)

  await e2e.restart()
  const data = confirmData()
  const first = privateCallback(data, {messageId: confirmId})
  const second = privateCallback(data, {messageId: confirmId})
  await Promise.all([e2e.send(first), e2e.send(second)])

  expect(outgoing()).toHaveLength(1)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 1})

  await e2e.send(privateCallback(data, {messageId: confirmId}))
  expect(outgoing()).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('a username reused before confirm still pays the snapshotted recipient', async () => {
  await e2e.dispose()
  e2e = await createE2E({mode: 'file'})
  await seedUser(e2e, {id: USER_A, username: 'user_a', firstName: 'User A'})
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  const confirmId = requiredMessageId()
  const data = confirmData()

  await e2e.container.users.update(USER_B, {username: 'user_b_was'})
  await seedUser(e2e, {id: USER_C, username: 'user_b', firstName: 'User C'})
  e2e.tg.reply('getChat', {id: USER_C, type: 'private', username: 'user_b', first_name: 'User C'})

  await e2e.restart()
  await e2e.send(privateCallback(data, {messageId: confirmId}))

  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: '100004 wallet', sats: AMOUNT, times: 0})
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('an old confirm nonce does not pay a reopened send, including another chat', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  const oldId = requiredMessageId()
  const oldData = confirmData()
  await e2e.send(privateCallback(staticCallback.cancel, {messageId: oldId}))
  expect(outgoing()).toHaveLength(0)

  e2e.tg.reply('getChat', {id: USER_C, type: 'private', username: 'user_c', first_name: 'User C'})
  await seedUser(e2e, {id: USER_C, username: 'user_c', firstName: 'User C'})
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_c'))
  await e2e.send(privateText(String(AMOUNT)))
  const newId = requiredMessageId()
  const newData = confirmData()
  expect(newData).not.toBe(oldData)

  await e2e.send(privateCallback(oldData, {messageId: newId}))
  expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/no longer active/)
  await e2e.send(privateCallback(oldData, {messageId: oldId}))
  await e2e.send(privateCallback(newData, {messageId: newId, chat: {id: USER_C}}))
  expect(outgoing()).toHaveLength(0)

  await e2e.send(privateCallback(newData, {messageId: newId}))
  expectPayoutsExactly(e2e.ln, {toWallet: '100004 wallet', sats: AMOUNT, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 0})
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('a BOLT11 in Send pays only from the invoice confirmation', async () => {
  credit(USER_A, 1_000)
  const before = await snapshot(e2e)
  const invoice = foreignInvoice(AMOUNT)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(invoice.bolt11))

  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Confirm the payment/)
  expect(outgoing()).toHaveLength(0)
  await e2e.send(pressWallet('internal', requiredMessageId()))

  expect(outgoing()).toHaveLength(1)
  expectPayoutsExactly(e2e.ln, {toWallet: 'master', sats: AMOUNT, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  expectLedgerBalanced(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('an LNURL custom amount and a fixed amount pay only after confirmation', async () => {
  credit(USER_A, 1_000)
  server = startServer({min: 10_000, max: 100_000})
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/from <b>10<\/b> to <b>100<\/b>/)
  expect(server.hits.callback).toBe(0)
  await e2e.send(privateText('5'))
  expect(server.hits.callback).toBe(0)
  expect(outgoing()).toHaveLength(0)
  await e2e.send(privateText(String(AMOUNT)))
  expect(server.hits.callback).toBe(1)
  expect(outgoing()).toHaveLength(0)
  await e2e.send(pressWallet('internal', requiredMessageId()))
  expect(outgoing()).toHaveLength(1)
  expectPayoutsExactly(e2e.ln, {toWallet: 'master', sats: AMOUNT, times: 1})

  server.stop()
  server = startServer({min: 20_000, max: 20_000})
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/asks for 20 sats/)
  await e2e.send(privateText('20'))
  expect(outgoing()).toHaveLength(1)
  await e2e.send(pressWallet('internal', requiredMessageId()))
  expect(outgoing()).toHaveLength(2)
  expect(
    e2e.ln.state.payments.filter(
      payment => !payment.out && payment.paid && payment.amountMsat === 20_000,
    ),
  ).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('an old invoice confirm does not pay the invoice reopened on the same message', async () => {
  credit(USER_A, 1_000)
  const first = foreignInvoice(AMOUNT)
  const second = foreignInvoice(50)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(first.bolt11))
  const oldId = requiredMessageId()
  const oldData = walletChoice('internal')
  await e2e.send(privateCallback(staticCallback.cancel, {messageId: oldId}))
  expect(outgoing()).toHaveLength(0)

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(second.bolt11))
  const newId = requiredMessageId()
  const newData = walletChoice('internal')
  expect(newData).not.toBe(oldData)

  await e2e.send(privateCallback(oldData, {messageId: newId}))
  expect(outgoing()).toHaveLength(0)
  expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/no longer active/)

  await e2e.send(privateCallback(newData, {messageId: newId}))
  expectPayoutsExactly(e2e.ln, {toWallet: 'master', sats: 50, times: 1})
  expect(
    e2e.ln.state.payments.filter(payment => payment.out && payment.amountMsat === AMOUNT * 1000),
  ).toHaveLength(0)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('an old LNURL confirm does not pay the amount reopened on the same message', async () => {
  credit(USER_A, 1_000)
  server = startServer({min: 10_000, max: 100_000})
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))
  await e2e.send(privateText(String(AMOUNT)))
  const oldId = requiredMessageId()
  const oldData = walletChoice('internal')
  await e2e.send(privateCallback(staticCallback.cancel, {messageId: oldId}))
  expect(outgoing()).toHaveLength(0)

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))
  await e2e.send(privateText('20'))
  const newId = requiredMessageId()
  const newData = walletChoice('internal')
  expect(newData).not.toBe(oldData)

  await e2e.send(privateCallback(oldData, {messageId: newId}))
  expect(outgoing()).toHaveLength(0)
  expect(String(e2e.tg.last('answerCallbackQuery')?.text)).toMatch(/no longer active/)

  await e2e.send(privateCallback(newData, {messageId: newId}))
  expect(
    e2e.ln.state.payments.filter(
      payment => payment.out && payment.paid && payment.amountMsat === 20_000,
    ),
  ).toHaveLength(1)
  expect(
    e2e.ln.state.payments.filter(payment => payment.out && payment.amountMsat === AMOUNT * 1000),
  ).toHaveLength(0)
  await expectNoConversations(e2e.db)
  expectNoErrors(e2e.logs)
})

test('an unclear LNURL pay is not paid again on the next Send', async () => {
  credit(USER_A, 1_000)
  server = startServer({min: 10_000, max: 100_000})
  e2e.ln.state.failNext(
    {
      method: 'POST',
      path: '/api/v1/payments',
      body: body => Boolean(body && typeof body === 'object' && Reflect.get(body, 'out') === true),
    },
    {status: 500, body: {detail: 'upstream timeout'}},
  )

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))
  await e2e.send(privateText(String(AMOUNT)))
  await e2e.send(pressWallet('internal', requiredMessageId()))

  expect(joinedText()).toMatch(/still being checked/)
  expect(outgoing()).toHaveLength(0)
  expect(server.hits.callback).toBe(1)

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))

  expect(joinedText()).toMatch(/still being checked/)
  expect(outgoing()).toHaveLength(0)
  expect(server.hits.callback).toBe(1)
})

test('a lightning address is not a username and pays nothing when the recipient is unreachable', async () => {
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('bob@localhost'))

  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Nothing was paid/)
  expect(String(e2e.tg.last('sendMessage')?.text)).not.toMatch(/Invalid username/)
  expect(outgoing()).toHaveLength(0)
  expectNoErrors(e2e.logs)
})

test('self and unknown usernames do not pay or create a wallet', async () => {
  const beforeUsers = (await e2e.db.select().from(usersTable)).length
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_a'))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/can't send sats to yourself/)
  await e2e.send(privateText('@missing_user'))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/doesn't have a ZapGram wallet/)
  expect((await e2e.db.select().from(usersTable)).length).toBe(beforeUsers)
  expect(outgoing()).toHaveLength(0)
  expect(await e2e.db.select().from(conversationsTable)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('an amount the wallet cannot cover pays nothing', async () => {
  await seedRecipient()
  credit(USER_A, 10)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText('11'))

  expect(joinedText()).toMatch(/Insufficient funds/)
  expect(outgoing()).toHaveLength(0)
})

test('a BOLT11, address, LNURL, or @username inside Send is not unrecognized text', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  const events = recordPosthog(e2e)
  const invoice = foreignInvoice(AMOUNT)
  server = startServer({min: 10_000, max: 100_000})
  const address = 'bob@localhost'

  await e2e.send(privateCallback(staticCallback.sendMenu))
  events.length = 0
  await e2e.send(privateText(invoice.bolt11))
  await e2e.send(privateCallback(staticCallback.cancel, {messageId: requiredMessageId()}))

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(server.lnurl))
  await e2e.send(privateCallback(staticCallback.cancel, {messageId: requiredMessageId()}))

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText(address))

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))

  expect(capturesOf(events, 'dm_unrecognized_text')).toEqual([])
  const dumped = JSON.stringify(e2e.logs)
  expect(dumped).not.toContain(invoice.bolt11)
  expect(dumped).not.toContain(server.lnurl)
  expect(dumped).not.toContain(address)
  expect(outgoing()).toHaveLength(0)
  expectNoErrors(e2e.logs)
})

test('@username outside Send does not transfer and does not swallow commands', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateText('@user_b'))

  expect(joinedText()).toMatch(/This is a Lightning wallet/)
  expect(outgoing()).toHaveLength(0)
  await expectNoConversations(e2e.db)

  await e2e.send(privateCommand('/wallet'))
  expect(visibleHtml(e2e.tg.last('sendRichMessage'))).toMatch(/Wallet/)

  await e2e.send(privateCallback(staticCallback.createInvoice))
  await e2e.send(privateText('@user_b'))
  expect(String(e2e.tg.last('sendMessage')?.text)).toMatch(/Invalid amount/)
  expect(outgoing()).toHaveLength(0)
  expect(await conversationNames()).toEqual([creatingInvoice.name])
  expectNoErrors(e2e.logs)
})

const METADATA = JSON.stringify([
  ['text/plain', 'Pay Alice'],
  ['text/identifier', 'alice@example.com'],
])

type LnurlServer = {
  lnurl: string
  hits: {callback: number}
  stop: () => void
}

let server: LnurlServer | undefined

function startServer(range: {min: number; max: number}): LnurlServer {
  const hits = {callback: 0}
  let port = 0
  const http = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname !== '/callback') {
        return Response.json({
          tag: 'payRequest',
          callback: `http://127.0.0.1:${port}/callback`,
          minSendable: range.min,
          maxSendable: range.max,
          metadata: METADATA,
        })
      }
      hits.callback += 1
      const sats = Number(url.searchParams.get('amount')) / 1000
      const hash = createHash('sha256').update(METADATA).digest('hex')
      const master = e2e.ln.state.walletByApiKey(e2e.container.config.LNBITS_ADMIN_KEY)
      if (!master) throw new Error('Fake LNbits master wallet not found')
      const invoice = e2e.ln.state.createInvoice({
        wallet: master,
        sats,
        memo: '',
        expirySec: 3600,
        descriptionHash: hash,
      })
      return Response.json({pr: invoice.bolt11})
    },
  })
  if (http.port === undefined) throw new Error('LNURL test server has no port')
  port = http.port
  return {
    lnurl: encode('lnurl', toWords(Buffer.from(`http://127.0.0.1:${port}/pay`)), 5000),
    hits,
    stop() {
      http.stop(true)
    },
  }
}

function seedRecipient(): Promise<unknown> {
  replyRecipient()
  return seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
}

function replyRecipient(): void {
  e2e.tg.reply('getChat', {id: USER_B, type: 'private', username: 'user_b', first_name: 'User B'})
}

function credit(userId: number, sats: number): void {
  const lnUser = e2e.ln.state.ensureUser(String(userId))
  const wallet = e2e.ln.state.walletsOfUser(lnUser.id)[0]
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  e2e.ln.state.credit(wallet.id, sats * 1000)
}

function foreignInvoice(sats: number) {
  const master = e2e.ln.state.walletByApiKey(e2e.container.config.LNBITS_ADMIN_KEY)
  if (!master) throw new Error('Fake LNbits master wallet not found')
  return e2e.ln.state.createInvoice({
    wallet: master,
    sats,
    memo: 'issued elsewhere',
    expirySec: 3600,
  })
}

function outgoing() {
  return e2e.ln.state.payments.filter(payment => payment.out)
}

function confirmData(payload = e2e.tg.last('editMessageText')): string {
  const markup = payload?.reply_markup as
    | {inline_keyboard?: {callback_data?: string}[][]}
    | undefined
  const data = (markup?.inline_keyboard ?? [])
    .flat()
    .map(button => button.callback_data)
    .find(value => value?.startsWith('confirm-send:'))
  if (!data) throw new Error('Expected a confirm-send nonce on the screen')
  return data
}

function confirm(messageId = requiredMessageId()): TestUpdate {
  return privateCallback(confirmData(), {messageId})
}

function walletChoice(which: 'internal' | 'nwc', payload = e2e.tg.last('editMessageText')): string {
  const markup = payload?.reply_markup as
    | {inline_keyboard?: {callback_data?: string}[][]}
    | undefined
  const data = (markup?.inline_keyboard ?? [])
    .flat()
    .map(button => button.callback_data)
    .find(value => value?.startsWith(`${which}:`))
  if (!data) throw new Error(`Expected a ${which} nonce on the screen`)
  return data
}

function pressWallet(which: 'internal' | 'nwc', messageId: number): TestUpdate {
  return privateCallback(walletChoice(which), {messageId})
}

function requiredMessageId(): number {
  const messageId = e2e.tg.lastMessageId('editMessageText')
  if (messageId === undefined) throw new Error('Expected an edited wizard message')
  return messageId
}

function visibleHtml(payload: Record<string, unknown> | undefined): string {
  if (!payload) return ''
  if (typeof payload.text === 'string') return payload.text
  const rich = payload.rich_message
  if (rich && typeof rich === 'object' && !Array.isArray(rich) && 'html' in rich) {
    return String(rich.html)
  }
  return ''
}

function joinedText(): string {
  return [...e2e.tg.of('sendMessage'), ...e2e.tg.of('editMessageText')]
    .map(call => String(call.text))
    .join('\n')
}

async function conversationNames(): Promise<string[]> {
  const rows = await e2e.db.select().from(conversationsTable)
  const state = rows[0]?.state
  if (!state || typeof state !== 'object') return []
  return Object.keys(state)
}

test('a new DM send blocked by an unresolved one says that nothing new was debited', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  e2e.ln.state.failNext(
    {
      method: 'POST',
      path: '/api/v1/payments',
      body: body => Boolean(body && typeof body === 'object' && Reflect.get(body, 'out') === true),
    },
    {status: 500, body: {detail: 'uncertain outcome'}},
  )
  await e2e.send(confirm())
  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(
    /This confirmation is still being checked/,
  )
  const balance = e2e.ln.state.wallets.find(
    wallet => wallet.username === String(USER_A),
  )?.balanceMsat
  replyRecipient()
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  await e2e.send(confirm())
  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(/previous transfer/)
  expect(visibleHtml(e2e.tg.last('editMessageText'))).toMatch(
    /new transfer was not started and nothing was debited/,
  )
  expect(e2e.ln.state.wallets.find(wallet => wallet.username === String(USER_A))?.balanceMsat).toBe(
    balance,
  )
  expect(await e2e.db.select().from(dmTransfersTable)).toHaveLength(1)
  expect(outgoing()).toHaveLength(0)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 0})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  await expectNoConversations(e2e.db)
})

for (const receiptFails of [false, true]) {
  test(`DM recovery sends ${receiptFails ? 'one fallback' : 'no duplicate'} sender receipt`, async () => {
    await seedRecipient()
    credit(USER_A, 1_000)
    await e2e.send(privateCallback(staticCallback.sendMenu))
    await e2e.send(privateText('@user_b'))
    await e2e.send(privateText(String(AMOUNT)))
    if (receiptFails)
      e2e.tg.fail('editMessageText', {
        error_code: 400,
        description: 'Bad Request: receipt rejected',
      })
    await e2e.send(confirm())
    const [row] = await e2e.db.select().from(dmTransfersTable)
    expect(row?.status).toBe('settled')
    expect(row?.senderNotified).toBe(!receiptFails)
    await recoverDmTransfers()
    await recoverDmTransfers()
    const senderReceipts = e2e.tg
      .of('sendMessage')
      .filter(call => Number(call.chat_id) === USER_A && /You sent/.test(String(call.text)))
    expect(senderReceipts).toHaveLength(receiptFails ? 1 : 0)
    expect(outgoing()).toHaveLength(1)
    expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 1})
    expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  })
}

test('a DM insufficient-funds refusal is not followed by an unpaid recovery notice', async () => {
  await seedRecipient()
  credit(USER_A, 1_000)
  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(AMOUNT)))
  e2e.ln.state.failNext(
    {
      method: 'POST',
      path: '/api/v1/payments',
      body: body => Boolean(body && typeof body === 'object' && Reflect.get(body, 'out') === true),
    },
    {status: 520, body: {status: 'failed', detail: 'Insufficient balance.'}},
  )
  await e2e.send(confirm())
  const [row] = await e2e.db.select().from(dmTransfersTable)
  expect(row?.phase).toBe('abandoned')
  expect(row?.senderNotified).toBe(true)
  const messages = e2e.tg.of('sendMessage').length
  await recoverDmTransfers()
  await recoverDmTransfers()
  expect(e2e.tg.of('sendMessage')).toHaveLength(messages)
  expect(await e2e.container.dmTransfers.listActionable(20, 0)).toEqual([])
  expect(outgoing()).toHaveLength(0)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: AMOUNT, times: 0})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees', sats: 0, times: 0})
  await expectNoConversations(e2e.db)
})
