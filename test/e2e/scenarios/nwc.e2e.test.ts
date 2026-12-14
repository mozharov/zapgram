import {afterAll, afterEach, beforeEach, expect, mock, spyOn, test} from 'bun:test'
import {conversationsTable, subscriptionPaymentsTable} from '@infra/db/schema.js'
import {NostrWallet as RealNostrWallet} from '@infra/nostr/wallet.js'
import {connectingNWC} from '@modules/wallet/telegram/conversations/connecting-nwc.js'
import {staticCallback} from '@telegram/callback-data.js'
import {expectNoErrors, expectPayoutsExactly} from '../asserts.js'
import {mintInvoice} from '../fakes/bolt11.js'
import {CHAT_GROUP, OWNER, USER_A, USER_B} from '../fixtures/ids.js'
import {seedChat, seedExpiringSubscription, seedUser} from '../fixtures/seed.js'
import {
  chatJoinRequest,
  groupEphemeralCommand,
  groupText,
  privateCallback,
  privateCommand,
  privateText,
} from '../fixtures/updates.js'
import {createE2E, type E2E} from '../harness.js'
import {capturesOf, recordPosthog} from '../record-posthog.js'
import {replayWizard} from '../replay-wizard.js'
import {expectDelta, snapshot} from '../state.js'
import {scenarioCoverage} from './coverage.js'

export const COVERS = scenarioCoverage.nwc

/**
 * NWC-positive branches of §7.3 and §7.5.
 *
 * `NostrWallet` dials real Nostr relays in its constructor, so this is the only scenario file
 * allowed to use `mock.module`. The fake settles LNbits invoices on `payInvoice` so tips and
 * subscription payments still move ledger money the way an external wallet would.
 */

const NWC_URL = `nostr+walletconnect://${'aa'.repeat(32)}?relay=wss://relay.example&secret=${'bb'.repeat(32)}`
const NWC_BALANCE_SATS = 5000
const TIP_SATS = 21
const PRICE = 1000

type NwcCall = {method: string; args: unknown[]}

const nwcCalls: NwcCall[] = []
let nwcMintedHash: string | undefined
let nwcBalanceMsat = NWC_BALANCE_SATS * 1000
let getBalanceShouldFail = false
let e2e: E2E

class FakeNostrWallet {
  nwcUrl: string

  constructor(nwcUrl: string, _memoFooter = '', _log?: unknown) {
    this.nwcUrl = nwcUrl
    nwcCalls.push({method: 'ctor', args: [nwcUrl]})
  }

  async getBalance(): Promise<number> {
    nwcCalls.push({method: 'getBalance', args: []})
    if (getBalanceShouldFail) throw new Error('NWC relay unavailable')
    return nwcBalanceMsat
  }

  async payInvoice(invoice: string): Promise<void> {
    nwcCalls.push({method: 'payInvoice', args: [invoice]})
    settleIncomingInvoice(invoice)
  }

  async createInvoice(msats: number, memo = ''): Promise<{invoice: string; payment_hash: string}> {
    nwcCalls.push({method: 'createInvoice', args: [msats, memo]})
    const invoice = mintInvoice({sats: msats / 1000, description: memo})
    nwcMintedHash = invoice.paymentHash
    return {invoice: invoice.bolt11, payment_hash: invoice.paymentHash}
  }

  async lookupInvoice(invoice: string): Promise<{preimage: string | null; fees_paid: number}> {
    nwcCalls.push({method: 'lookupInvoice', args: [invoice]})
    return {preimage: 'fake-preimage', fees_paid: 0}
  }
}

// Sole exception to the e2e “no mocks” rule — see plan P4 / step 4.13.
mock.module('@infra/nostr/wallet.js', () => ({
  NostrWallet: FakeNostrWallet,
}))

afterAll(() => {
  mock.module('@infra/nostr/wallet.js', () => ({
    NostrWallet: RealNostrWallet,
  }))
})

beforeEach(async () => {
  nwcCalls.length = 0
  nwcMintedHash = undefined
  nwcBalanceMsat = NWC_BALANCE_SATS * 1000
  getBalanceShouldFail = false
  e2e = await createE2E()
  await seedUser(e2e, {
    id: USER_A,
    username: 'user_a',
    firstName: 'User A',
    languageCode: 'en',
  })
})

afterEach(async () => {
  await e2e.dispose()
})

// --- Connect / disconnect / screen copy ---

test('an invoice minted through NWC includes its payment hash in analytics once', async () => {
  const events = recordPosthog(e2e)
  await connectNwc()
  await e2e.send(privateCallback(staticCallback.createInvoice))
  await e2e.send(pressWallet('nwc', requiredPromptMessageId()))
  await e2e.send(privateText('21'))

  expect(nwcMintedHash).toBeDefined()
  const created = capturesOf(events, 'invoice_created')
  expect(created).toHaveLength(1)
  expect(created[0]?.properties).toEqual({
    payment_hash: nwcMintedHash,
    amount_sats: 21,
    wallet_type: 'nwc',
    has_memo: false,
    memo_path: 'none',
    is_replacement: false,
  })
  const messageId = e2e.tg.lastMessageId('sendWidget')
  if (messageId === undefined) throw new Error('Expected the NWC invoice widget')
  await e2e.send(privateCallback(staticCallback.wallet, {messageId}))
  expect(capturesOf(events, 'invoice_created')).toEqual(created)
  expect(nwcCalls.filter(call => call.method === 'createInvoice')).toHaveLength(1)
  expect(e2e.ln.state.payments).toHaveLength(0)
  expect(await e2e.db.select().from(conversationsTable)).toEqual([])
  expectNoErrors(e2e.logs)
})

test('connecting NWC validates the wallet and stores only nwc_url', async () => {
  const before = await snapshot(e2e)

  await e2e.send(privateCallback(staticCallback.connectNwc))
  await expectDelta(e2e, () => e2e.send(privateText(NWC_URL)), {
    db: {
      users: {
        changed: 1,
        match: rows => {
          expect(rows[0]?.after).toMatchObject({id: USER_A, nwcUrl: NWC_URL, nwcTips: false})
        },
      },
      // conversation row is created on connect-nwc and removed when the URL is accepted
      conversations: {removed: 1},
    },
    telegram: [
      {method: 'deleteMessage', to: USER_A},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'editMessageText', to: USER_A, text: /Wallet connected with NWC/},
    ],
  })

  const after = await snapshot(e2e)
  expect(after.db.users).toHaveLength(1)
  expect(after.db.users[0]).toMatchObject({nwcUrl: NWC_URL, nwcTips: false})
  expect(after.db.conversations).toEqual([])
  expect(after.lnbits.wallets).toEqual(before.lnbits.wallets)
  expect(after.lnbits.payments).toEqual(before.lnbits.payments)

  // The wizard's own prompt becomes the report and keeps a self-disappearing "Open wallet" button
  // rather than sending the wallet screen straight away.
  const report = e2e.tg.last('editMessageText')
  expect(report?.reply_markup).toEqual({
    inline_keyboard: [[{text: '👛 Open wallet', callback_data: staticCallback.openMenu}]],
  })

  await expectDelta(e2e, () => e2e.send(privateCallback(staticCallback.openMenu)), {
    telegram: [
      {method: 'answerCallbackQuery'},
      {method: 'sendRichMessage', to: USER_A, text: /<b>ZapGram:<\/b> 0 sats/},
    ],
  })
  const walletText = richHtmlOf(e2e.tg.last('sendRichMessage'))
  expect(walletText).toMatch(/<b>NWC:<\/b> 5\D?000 sats/)
  expect(walletText).not.toMatch(/<b>Balance:<\/b>/)

  expect(nwcCalls.filter(call => call.method === 'getBalance').length).toBeGreaterThanOrEqual(1)
  expectNoErrors(e2e.logs)
})

test('replaying NWC connection does not validate or write the wallet twice', async () => {
  const update = spyOn(e2e.container.users, 'update')
  try {
    await replayWizard(e2e, connectingNWC, privateText(NWC_URL), () => {
      expect(nwcCalls.filter(call => call.method === 'getBalance')).toHaveLength(1)
      expect(update.mock.calls.filter(([, data]) => data.nwcUrl === NWC_URL)).toHaveLength(1)
      expect(
        e2e.tg.of('editMessageText').filter(call => /Wallet connected/.test(String(call.text))),
      ).toHaveLength(1)
    })
    expectNoErrors(e2e.logs)
  } finally {
    update.mockRestore()
  }
})

test('an invalid NWC URL keeps the prompt active and can be corrected', async () => {
  await e2e.send(privateCallback(staticCallback.connectNwc))

  const invalidInput = privateText('https://example.com/wallet')
  const invalidMessageId = invalidInput.message?.message_id
  if (invalidMessageId === undefined) throw new Error('Expected the invalid NWC input message')
  await expectDelta(e2e, () => e2e.send(invalidInput), {
    db: {conversations: {changed: 1}},
    telegram: [{method: 'sendMessage', to: USER_A, text: /Invalid NWC URL/}],
  })
  expect(await e2e.db.select().from(conversationsTable)).toHaveLength(1)

  const correctedInput = privateText(NWC_URL)
  const telegramMark = e2e.tg.calls.length
  await expectDelta(e2e, () => e2e.send(correctedInput), {
    db: {users: {changed: 1}, conversations: {removed: 1}},
    telegram: [
      {method: 'deleteMessages', to: USER_A},
      {method: 'deleteMessage', to: USER_A},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'editMessageText', to: USER_A, text: /Wallet connected with NWC/},
    ],
  })
  expect(deletedMessageIdsSince(telegramMark)).toContain(invalidMessageId)

  expect(await e2e.container.users.findById(USER_A)).toMatchObject({nwcUrl: NWC_URL})
  expectNoErrors(e2e.logs)
})

test('a failed NWC validation leaves nwc_url null', async () => {
  getBalanceShouldFail = true
  const before = await snapshot(e2e)

  await e2e.send(privateCallback(staticCallback.connectNwc))
  await e2e.send(privateText(NWC_URL))

  expect(await e2e.container.users.findById(USER_A)).toMatchObject({nwcUrl: null})
  const after = await snapshot(e2e)
  expect(after.db.users).toEqual(before.db.users)
  expect(after.db.conversations).toEqual([])
  expect(after.lnbits).toEqual(before.lnbits)
  expect(e2e.tg.of('sendMessage').some(call => /Wallet connected/.test(String(call.text)))).toBe(
    false,
  )
  expect(errorMessages()).toContain('Bot error')
})

test('disconnecting NWC clears nwc_url and nwc_tips', async () => {
  await connectNwc({nwcTips: true})

  await expectDelta(e2e, () => e2e.send(privateCallback(staticCallback.disconnectNwc)), {
    db: {
      users: {
        changed: 1,
        match: rows => {
          expect(rows[0]?.after).toMatchObject({id: USER_A, nwcUrl: null, nwcTips: false})
        },
      },
    },
    telegram: [
      {method: 'deleteMessage', to: USER_A},
      {method: 'sendMessage', to: USER_A, text: /Wallet disconnected/},
      // Same-request wallet must already be the single-balance copy (ctx.nwc cleared).
      {method: 'sendRichMessage', to: USER_A, text: /<b>Balance:<\/b>/},
    ],
  })

  expect(await e2e.container.users.findById(USER_A)).toMatchObject({nwcUrl: null, nwcTips: false})
  const walletText = richHtmlOf(e2e.tg.last('sendRichMessage'))
  expect(walletText).not.toMatch(/NWC:/)
  expectNoErrors(e2e.logs)
})

test('/wallet with a connected NWC shows both balances', async () => {
  await connectNwc()
  creditInternal(USER_A, 1234)

  await expectDelta(e2e, () => e2e.send(privateCommand('/wallet')), {
    telegram: [{method: 'sendRichMessage', to: USER_A, text: /<b>ZapGram:<\/b> 1\D?234 sats/}],
  })

  const text = richHtmlOf(e2e.tg.last('sendRichMessage'))
  expect(text).toMatch(/<b>NWC:<\/b> 5\D?000 sats/)
  expect(text).not.toMatch(/<b>Balance:<\/b>/)
  expect(nwcCalls.some(call => call.method === 'getBalance')).toBe(true)
  expectNoErrors(e2e.logs)
})

test('the NWC menu with a connected wallet offers disconnect and tips toggle', async () => {
  await connectNwc()

  await expectDelta(e2e, () => e2e.send(privateCallback(staticCallback.settings)), {
    telegram: [{method: 'editMessageText', to: USER_A, text: /Connecting an external wallet/}],
  })

  expect(callbackDataOf(e2e.tg.last('editMessageText'))).toEqual([
    staticCallback.toggleNwcTips,
    staticCallback.disconnectNwc,
    staticCallback.wallet,
  ])
  expectNoErrors(e2e.logs)
})

test('text during wallet selection cancels the action and returns to Wallet', async () => {
  await connectNwc()
  await e2e.send(privateCallback(staticCallback.createInvoice))
  expect(plainCallbacks(e2e.tg.last('editMessageText'))).toEqual(['internal', 'nwc', 'cancel'])
  const cancellation = privateText('internal')

  await expectDelta(e2e, () => e2e.send(cancellation), {
    db: {conversations: {removed: 1}},
    telegram: [
      {method: 'editMessageText', to: USER_A, text: /Wallet/},
      {method: 'deleteMessage', to: USER_A},
    ],
  })

  expect(e2e.tg.last('deleteMessage')?.message_id).toBe(cancellation.message?.message_id)
  expectNoErrors(e2e.logs)
})

test('paying an invoice shows decoded details before the wallet picker', async () => {
  await connectNwc()
  creditInternal(USER_A, 2000)
  const invoice = foreignInvoice(100)
  await e2e.send(privateCallback(staticCallback.payInvoice))

  await e2e.send(privateText(invoice.bolt11))

  const prompt = e2e.tg.last('editMessageText')
  expect(String(prompt?.text)).toMatch(/Amount: <b>100 sats/)
  expect(String(prompt?.text)).toMatch(/Select a wallet to pay this invoice/)
  expect(String(prompt?.text)).toContain('<blockquote expandable>')
  expect(String(prompt?.text)).not.toMatch(/Powered by t\.me\/zap_gram_bot/)
  expect(String(prompt?.text)).not.toMatch(/Description:/)
  expect(prompt?.link_preview_options).toEqual({is_disabled: true})
  expect(plainCallbacks(prompt)).toEqual(['internal', 'nwc', 'cancel'])
  expect(buttonTextsOf(prompt)).toEqual(expect.arrayContaining(['🤖 ZapGram', '⚡️ NWC']))
  expectNoErrors(e2e.logs)
})

test('paying an invoice confirms the only wallet that can cover it', async () => {
  await connectNwc()
  const invoice = foreignInvoice(100)
  await e2e.send(privateCallback(staticCallback.payInvoice))

  await e2e.send(privateText(invoice.bolt11))

  // The internal balance is empty, so NWC is the only rail: nothing left to choose between.
  const prompt = e2e.tg.last('editMessageText')
  expect(plainCallbacks(prompt)).toEqual(['nwc', 'cancel'])
  expect(buttonTextsOf(prompt)).toContain('📤 Pay Invoice')
  expect(String(prompt?.text)).toMatch(/Paying from your NWC wallet\. Confirm the payment/)
  expect(String(prompt?.text)).not.toMatch(/Select a wallet/)
  expectNoErrors(e2e.logs)
})

test('paying an invoice hides NWC and notes it when the balance cannot be read', async () => {
  getBalanceShouldFail = true
  await connectNwc()
  creditInternal(USER_A, 2000)
  const invoice = foreignInvoice(100)
  await e2e.send(privateCallback(staticCallback.payInvoice))

  await e2e.send(privateText(invoice.bolt11))

  const prompt = e2e.tg.last('editMessageText')
  expect(String(prompt?.text)).toMatch(/Couldn't reach the connected NWC wallet/)
  expect(plainCallbacks(prompt)).toEqual(['internal', 'cancel'])
  expect(buttonTextsOf(prompt)).toContain('📤 Pay Invoice')
  // An unreachable NWC leaves one payable wallet, and the screen has to say which one it is.
  expect(String(prompt?.text)).toMatch(/Paying from your ZapGram wallet\. Confirm the payment/)
  expect(buttonTextsOf(prompt).join('\n')).not.toMatch(/NWC/)
  expectNoErrors(e2e.logs)
})

test('wallet selection consumes Cancel from its own prompt', async () => {
  await connectNwc()
  await e2e.send(privateCallback(staticCallback.createInvoice))

  await expectDelta(
    e2e,
    () => e2e.send(privateCallback(staticCallback.cancel, {messageId: requiredPromptMessageId()})),
    {
      db: {conversations: {removed: 1}},
      telegram: [
        {method: 'answerCallbackQuery'},
        {method: 'editMessageText', to: USER_A, text: /Wallet/},
      ],
    },
  )
  expectNoErrors(e2e.logs)
})

// --- Tips via NWC ---

test('a group tip with nwc_tips pays through NWC and leaves the sender LNbits balance alone', async () => {
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  await connectNwc({nwcTips: true})
  // This scenario is about the payment rail, not the one-time donation offer.
  await e2e.container.users.update(USER_A, {donationOfferShownAt: new Date()})
  creditInternal(USER_A, 1000)
  const senderBefore = internalBalanceMsat(USER_A)
  const recipientBefore = internalBalanceMsat(USER_B)
  const payCallsBefore = nwcCalls.filter(call => call.method === 'payInvoice').length

  await expectDelta(
    e2e,
    () => e2e.send(groupText('/tip 21 @user_b', {from: {id: USER_A, username: 'user_a'}})),
    {
      db: {tipCommands: {added: 1}},
      lnbits: {
        balances: {'100002 wallet': TIP_SATS},
        payments: [{out: false, sats: TIP_SATS, times: 1}],
      },
      telegram: [
        {method: 'deleteMessage', to: CHAT_GROUP},
        {method: 'sendChatAction', to: CHAT_GROUP},
        {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @user_b/},
        {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
      ],
    },
  )

  expect(internalBalanceMsat(USER_A)).toBe(senderBefore)
  expect(internalBalanceMsat(USER_B)).toBe(recipientBefore + TIP_SATS * 1000)
  // External NWC money — no outgoing payment on any LNbits wallet.
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(payCallsBefore + 1)
  const payCall = [...nwcCalls].reverse().find(call => call.method === 'payInvoice')
  const paidInvoice = String(payCall?.args[0] ?? '')
  expect(paidInvoice.startsWith('lnbc')).toBe(true)
  expectNoErrors(e2e.logs)
})

test('a redelivered ephemeral tip pays through NWC only once', async () => {
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  await connectNwc({nwcTips: true})
  const update = groupEphemeralCommand('/tip 21 @user_b')
  const paysBefore = nwcCalls.filter(call => call.method === 'payInvoice').length
  await e2e.send(update)
  await expectDelta(e2e, () => e2e.send({...update, update_id: update.update_id + 10000}), {})
  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(paysBefore + 1)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: TIP_SATS, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees wallet', sats: TIP_SATS, times: 0})
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(0)
  expectNoErrors(e2e.logs)
})

test('a private send through NWC emits one dm_transfer_sent', async () => {
  const events = recordPosthog(e2e)
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  // The internal balance is empty, so NWC is the only wallet that can pay.
  await connectNwc()
  e2e.tg.reply('getChat', {id: USER_B, type: 'private', username: 'user_b', first_name: 'User B'})

  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(TIP_SATS)))
  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(0)
  const confirmId = e2e.tg.lastMessageId('editMessageText')
  if (confirmId === undefined) throw new Error('Expected the send confirmation')
  await e2e.send(nwcConfirm(confirmId))

  expect(capturesOf(events, 'dm_transfer_sent')).toEqual([
    {
      event: 'dm_transfer_sent',
      distinctId: String(USER_A),
      properties: {amount_sats: TIP_SATS, payment_method: 'nwc'},
    },
  ])
  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(1)
  expect(internalBalanceMsat(USER_B)).toBe(TIP_SATS * 1000)
  expectNoErrors(e2e.logs)
})

test('choosing a wallet does not pay until the send is confirmed', async () => {
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  await connectNwc()
  creditInternal(USER_A, 1_000)
  e2e.tg.reply('getChat', {id: USER_B, type: 'private', username: 'user_b', first_name: 'User B'})

  await e2e.send(privateCallback(staticCallback.sendMenu))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(TIP_SATS)))

  const pickerId = e2e.tg.lastMessageId('editMessageText')
  if (pickerId === undefined) throw new Error('Expected the wallet picker')
  expect(plainCallbacks(e2e.tg.last('editMessageText'))).toEqual(
    expect.arrayContaining(['internal', 'nwc', 'cancel']),
  )
  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(0)
  expect(internalBalanceMsat(USER_A)).toBe(1_000 * 1000)

  await e2e.send(pressWallet('nwc', pickerId))
  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(0)
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Nothing is sent until you confirm/)
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/NWC/)
  const confirmId = e2e.tg.lastMessageId('editMessageText')
  if (confirmId === undefined) throw new Error('Expected the send confirmation')

  await e2e.send(nwcConfirm(confirmId))

  expect(nwcCalls.filter(call => call.method === 'payInvoice')).toHaveLength(1)
  expect(internalBalanceMsat(USER_A)).toBe(1_000 * 1000)
  expect(internalBalanceMsat(USER_B)).toBe(TIP_SATS * 1000)
  expectNoErrors(e2e.logs)
})

// --- Subscriptions via NWC ---

test('a join chooser offers the balance button when the NWC balance covers the price', async () => {
  await seedUser(e2e, {id: OWNER, username: 'chat_owner', firstName: 'Chat Owner'})
  await connectNwc()
  await seedChat(e2e, {
    id: CHAT_GROUP,
    ownerId: OWNER,
    title: 'E2E paid chat',
    type: 'supergroup',
    status: 'active',
    paymentType: 'one_time',
    price: PRICE,
  })

  await expectDelta(
    e2e,
    () =>
      e2e.send(
        chatJoinRequest('supergroup', {
          from: {id: USER_A, username: 'user_a', language_code: 'en'},
        }),
      ),
    {
      telegram: [{method: 'sendRichMessage', to: USER_A, text: /Choose how you want to pay/}],
    },
  )

  const callbacks = callbackDataOf(e2e.tg.last('sendRichMessage'))
  expect(callbacks).toContain(`pay-join-balance:${CHAT_GROUP}:nwc`)
  expect(callbacks.some(data => data.startsWith('pay-lightning:'))).toBe(true)
  expect(callbacks.some(data => data.endsWith(':wallet'))).toBe(false)
  expect(nwcCalls.some(call => call.method === 'getBalance')).toBe(true)
  expectNoErrors(e2e.logs)
})

test('paying a join via NWC balance settles the master invoice without debiting the user', async () => {
  await seedUser(e2e, {id: OWNER, username: 'chat_owner', firstName: 'Chat Owner'})
  await connectNwc()
  await seedChat(e2e, {
    id: CHAT_GROUP,
    ownerId: OWNER,
    title: 'E2E paid chat',
    type: 'supergroup',
    status: 'active',
    paymentType: 'one_time',
    price: PRICE,
  })

  await e2e.send(
    chatJoinRequest('supergroup', {
      from: {id: USER_A, username: 'user_a', language_code: 'en'},
    }),
  )
  const balancePayData = callbackDataOf(e2e.tg.last('sendRichMessage')).find(
    data => data === `pay-join-balance:${CHAT_GROUP}:nwc`,
  )
  if (!balancePayData) throw new Error('Expected a pay-join-balance NWC button')

  const userBefore = internalBalanceMsat(USER_A)
  const masterBefore = masterBalanceMsat()
  nwcCalls.length = 0

  await expectDelta(e2e, () => e2e.send(privateCallback(balancePayData)), {
    db: {
      subscriptionIntents: {added: 1},
      subscriptionPayments: {added: 1},
    },
    lnbits: {
      balances: {'master wallet': PRICE},
      // Unpaid master invoice flips to paid — external money, no outgoing LNbits leg.
      payments: [{out: false, sats: PRICE, times: 1}],
    },
    telegram: [
      {method: 'deleteMessage', to: USER_A},
      {method: 'answerCallbackQuery'},
      {method: 'sendMessage', to: USER_A, text: /Payment completed/},
    ],
  })

  expect(internalBalanceMsat(USER_A)).toBe(userBefore)
  expect(masterBalanceMsat()).toBe(masterBefore + PRICE * 1000)
  expect(nwcCalls.some(call => call.method === 'payInvoice')).toBe(true)
  const payments = await e2e.db.select().from(subscriptionPaymentsTable)
  expect(payments).toHaveLength(1)
  expect(payments[0]?.settledAt).toBeNull() // settle job is a separate tick
  expect(
    e2e.ln.state.payments.some(
      payment => !payment.out && payment.paid && payment.amountMsat === PRICE * 1000,
    ),
  ).toBe(true)
  expectNoErrors(e2e.logs)
})

test('an insufficient NWC balance does not offer the NWC pay button', async () => {
  nwcBalanceMsat = (PRICE - 1) * 1000
  await seedUser(e2e, {id: OWNER, username: 'chat_owner', firstName: 'Chat Owner'})
  await connectNwc()
  await seedChat(e2e, {
    id: CHAT_GROUP,
    ownerId: OWNER,
    title: 'E2E paid chat',
    type: 'supergroup',
    status: 'active',
    paymentType: 'one_time',
    price: PRICE,
  })

  await e2e.send(
    chatJoinRequest('supergroup', {
      from: {id: USER_A, username: 'user_a', language_code: 'en'},
    }),
  )

  const callbacks = callbackDataOf(e2e.tg.last('sendRichMessage'))
  expect(callbacks.some(data => data.endsWith(':nwc'))).toBe(false)
  expect(callbacks.some(data => data.startsWith('pay-lightning:'))).toBe(true)
  expectNoErrors(e2e.logs)
})

// --- Auto-renew via NWC ---

const RENEWAL_FEE = 50 // SUBSCRIPTION_FEE_PERCENT default 5% of PRICE
const RENEWAL_OWNER_PAYOUT = PRICE - RENEWAL_FEE

test('an expiring subscription auto-renews via NWC when the internal balance is empty', async () => {
  await seedUser(e2e, {id: OWNER, username: 'chat_owner', firstName: 'Chat Owner'})
  await connectNwc()
  await seedChat(e2e, {
    id: CHAT_GROUP,
    ownerId: OWNER,
    title: 'E2E paid chat',
    type: 'supergroup',
    status: 'active',
    paymentType: 'monthly',
    price: PRICE,
  })
  const subscription = await seedExpiringSubscription(e2e, {price: PRICE, autoRenew: true})
  // Internal balance stays empty — auto-renew must fall back to NWC.
  const userBefore = internalBalanceMsat(USER_A)
  const ownerWallet = walletByUsername(OWNER)
  const feeWallet = walletByName('fees wallet')
  nwcCalls.length = 0

  await expectDelta(e2e, () => e2e.jobs.expiringSubscriptions(), {
    db: {
      subscriptions: {
        changed: 1,
        match: rows => {
          expect(rows).toHaveLength(1)
          const row = rows[0]
          if (!row?.after || !(row.after instanceof Object)) {
            throw new Error('Expected subscription after-row')
          }
          if (!subscription.endsAt) throw new Error('Expiring seed must have endsAt')
          const beforeEndsAt = subscription.endsAt
          expect(row.before).toMatchObject({id: subscription.id, endsAt: beforeEndsAt})
          expect(row.after).toMatchObject({
            id: subscription.id,
            price: PRICE,
            autoRenew: true,
            notificationSent: false,
          })
          const afterEndsAt = (row.after as {endsAt: Date}).endsAt
          expect(afterEndsAt.getTime()).toBeGreaterThan(beforeEndsAt.getTime())
        },
      },
    },
    lnbits: {
      // NWC credits master externally (no user LNbits debit); settle pays owner + fee.
      balances: {
        [ownerWallet.name]: RENEWAL_OWNER_PAYOUT,
        [feeWallet.name]: RENEWAL_FEE,
      },
      payments: [
        {out: false, sats: PRICE, times: 1},
        {out: false, sats: RENEWAL_OWNER_PAYOUT, times: 1},
        {out: true, sats: RENEWAL_OWNER_PAYOUT, times: 1},
        {out: false, sats: RENEWAL_FEE, times: 1},
        {out: true, sats: RENEWAL_FEE, times: 1},
      ],
    },
    telegram: [
      {method: 'approveChatJoinRequest', to: CHAT_GROUP},
      {method: 'sendMessage', to: USER_A, text: /has been extended|продлена/i},
      {method: 'sendMessage', to: OWNER, text: /New subscription payment/},
    ],
  })

  expect(internalBalanceMsat(USER_A)).toBe(userBefore)
  expect(nwcCalls.some(call => call.method === 'payInvoice')).toBe(true)
  expect(await e2e.db.query.subscriptionPaymentsTable.findMany()).toEqual([])
  // Balance pay fails (empty wallet) before NWC succeeds — those errors are expected.
  expect(errorMessages().some(msg => msg.includes('Error paying invoice from balance'))).toBe(true)
})

// --- helpers ---

function richHtmlOf(payload: Record<string, unknown> | undefined): string {
  const richMessage = payload?.rich_message
  if (!richMessage || typeof richMessage !== 'object' || Array.isArray(richMessage)) return ''
  return String(Reflect.get(richMessage, 'html') ?? '')
}

/**
 * Credit an LNbits wallet as if an external NWC payment just settled its unpaid invoice.
 * Money enters the fake ledger from outside — the same shape a real NWC pay produces.
 */
function settleIncomingInvoice(bolt11: string): void {
  const payment = e2e.ln.state.payments.find(
    candidate => candidate.bolt11 === bolt11 && !candidate.out,
  )
  if (!payment) {
    throw new Error(`Fake NWC payInvoice: no LNbits invoice for ${bolt11.slice(0, 24)}…`)
  }
  if (payment.paid) return
  const wallet = e2e.ln.state.wallets.find(candidate => candidate.id === payment.walletId)
  if (!wallet) throw new Error(`Fake NWC payInvoice: wallet ${payment.walletId} missing`)
  payment.paid = true
  wallet.balanceMsat += payment.amountMsat
}

async function connectNwc(opts: {nwcTips?: boolean} = {}): Promise<void> {
  await e2e.container.users.update(USER_A, {
    nwcUrl: NWC_URL,
    nwcTips: opts.nwcTips ?? false,
  })
}

function nwcConfirm(messageId: number) {
  const markup = e2e.tg.last('editMessageText')?.reply_markup as
    | {inline_keyboard?: {callback_data?: string}[][]}
    | undefined
  const data = (markup?.inline_keyboard ?? [])
    .flat()
    .map(button => button.callback_data)
    .find(value => value?.startsWith('confirm-send:'))
  if (!data) throw new Error('Expected a confirm-send nonce on the screen')
  return privateCallback(data, {messageId})
}

function creditInternal(userId: number, sats: number): void {
  const lnUser = e2e.ln.state.ensureUser(String(userId))
  const wallet = e2e.ln.state.walletsOfUser(lnUser.id)[0]
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  e2e.ln.state.credit(wallet.id, sats * 1000)
}

function internalBalanceMsat(userId: number): number {
  const lnUser = e2e.ln.state.getUserByUsername(String(userId))
  const wallet = lnUser ? e2e.ln.state.walletsOfUser(lnUser.id)[0] : undefined
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  return wallet.balanceMsat
}

function masterBalanceMsat(): number {
  const master = e2e.ln.state.walletByApiKey(e2e.container.config.LNBITS_ADMIN_KEY)
  if (!master) throw new Error('Fake LNbits master wallet not found')
  return master.balanceMsat
}

function walletByUsername(userId: number) {
  const lnUser = e2e.ln.state.getUserByUsername(String(userId))
  const wallet = lnUser ? e2e.ln.state.walletsOfUser(lnUser.id)[0] : undefined
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  return wallet
}

function walletByName(name: string) {
  const wallet = e2e.ln.state.wallets.find(candidate => candidate.name === name)
  if (!wallet) throw new Error(`Fake LNbits wallet not found: ${name}`)
  return wallet
}

function foreignInvoice(sats: number) {
  const master = e2e.ln.state.walletByApiKey(e2e.container.config.LNBITS_ADMIN_KEY)
  if (!master) throw new Error('Fake LNbits master wallet not found')
  return e2e.ln.state.createInvoice({
    wallet: master,
    sats,
    memo: e2e.container.config.memoFooter,
    expirySec: 3600,
  })
}

function plainCallbacks(payload: Record<string, unknown> | undefined): string[] {
  return callbackDataOf(payload).map(data => data.replace(/^(internal|nwc):.+$/, '$1'))
}

function pressWallet(which: 'internal' | 'nwc', messageId: number) {
  const data = callbackDataOf(e2e.tg.last('editMessageText')).find(item =>
    item.startsWith(`${which}:`),
  )
  if (!data) throw new Error(`Expected a ${which} nonce on the screen`)
  return privateCallback(data, {messageId})
}

function callbackDataOf(payload: Record<string, unknown> | undefined): string[] {
  const markup = payload?.reply_markup as {inline_keyboard?: {callback_data?: string}[][]}
  return (markup?.inline_keyboard ?? []).flat().flatMap(button => button.callback_data ?? [])
}

function buttonTextsOf(payload: Record<string, unknown> | undefined): string[] {
  const markup = payload?.reply_markup as {inline_keyboard?: {text?: string}[][]}
  return (markup?.inline_keyboard ?? [])
    .flat()
    .flatMap(button => (typeof button.text === 'string' ? [button.text] : []))
}

function requiredPromptMessageId(): number {
  const edited = e2e.tg.lastMessageId('editMessageText')
  if (edited !== undefined) return edited
  const messageId = e2e.tg.lastMessageId('sendMessage')
  if (messageId === undefined) throw new Error('Expected an outbound prompt message ID')
  return messageId
}

function errorMessages(): string[] {
  return e2e.logs
    .filter(log => log.level === 'error' || log.level === 50)
    .map(log => String(log.msg ?? ''))
}

function deletedMessageIdsSince(mark: number): number[] {
  return e2e.tg.calls
    .slice(mark)
    .filter(call => call.method === 'deleteMessages')
    .flatMap(call => (Array.isArray(call.payload.message_ids) ? call.payload.message_ids : []))
    .map(Number)
}
