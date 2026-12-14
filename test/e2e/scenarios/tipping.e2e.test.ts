import {afterEach, beforeEach, expect, test} from 'bun:test'
import {donationsTable, tipCommandsTable, usersTable} from '@infra/db/schema.js'
import {sendingToUser} from '@modules/tipping/telegram/sending-to-user.js'
import {staticCallback} from '@telegram/callback-data.js'
import {expectNoErrors, expectPayoutsExactly} from '../asserts.js'
import {CHAT_CHANNEL, CHAT_GROUP, OWNER, USER_A, USER_B} from '../fixtures/ids.js'
import {seedUser} from '../fixtures/seed.js'
import {
  groupEphemeralCallback,
  groupEphemeralCommand,
  groupReply,
  groupReplyToChannel,
  groupText,
  groupTextAsAnonymousAdmin,
  groupTextAsChannel,
  privateCallback,
  privateText,
  type TestUpdate,
} from '../fixtures/updates.js'
import {createE2E, type E2E} from '../harness.js'
import {capturesOf, recordPosthog} from '../record-posthog.js'
import {replayWizard} from '../replay-wizard.js'
import {
  expectDelta,
  expectLedgerBalanced,
  snapshot,
  type TelegramCallExpectation,
} from '../state.js'
import {scenarioCoverage} from './coverage.js'

export const COVERS = scenarioCoverage.tipping

/**
 * Internal tips, whether they start in a group or in the private send conversation.
 *
 * A successful tip is one paid invoice on the recipient's wallet and one matching outgoing
 * payment on the sender's wallet. The assertions below name every balance and Bot API call so a
 * friendly confirmation cannot hide a missing transfer, a wrong recipient, or a duplicate payout.
 *
 * A connected NWC wallet takes a different route and is deliberately not represented here.
 */

const TIP_SATS = 21
const STARTING_BALANCE_SATS = 1000
const CHAT_OWNER = 777

type TelegramExpectation = TelegramCallExpectation

let e2e: E2E

beforeEach(async () => {
  e2e = await createE2E()
})

afterEach(async () => {
  await e2e.dispose()
})

// --- Private send conversation ---

test('the private send conversation transfers sats and closes after the amount', async () => {
  await seedSenderAndRecipient()
  e2e.tg.reply('getChat', {
    id: USER_B,
    type: 'private',
    username: 'user_b',
    first_name: 'User B',
  })
  await e2e.send(privateCallback(staticCallback.sendToUser))
  const usernameInput = privateText('@user_b')
  const usernameMessageId = usernameInput.message?.message_id
  if (usernameMessageId === undefined) throw new Error('Expected the username input message')
  const telegramMark = e2e.tg.calls.length
  await e2e.send(usernameInput)

  expect(e2e.tg.last('getChat')?.chat_id).toBe(USER_B)
  // The accepted @username is echoed into every later screen, so the typed message is noise.
  const deletedSingle = e2e.tg.calls
    .slice(telegramMark)
    .filter(call => call.method === 'deleteMessage')
    .map(call => Number(call.payload.message_id))
  expect(deletedSingle).toContain(usernameMessageId)

  await e2e.send(privateText(String(TIP_SATS)))
  expect(String(e2e.tg.last('editMessageText')?.text)).toMatch(/Nothing is sent until you confirm/)
  expect(walletBalanceMsat(USER_B)).toBe(0)

  await expectInternalTransfer(
    () => e2e.send(confirmSendUpdate()),
    USER_B,
    '100002 wallet',
    [
      {method: 'answerCallbackQuery'},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
      {method: 'editMessageText', to: USER_A, text: /You sent 21 sats(?: \(\$[^)]+\))? to @user_b/},
    ],
    {conversationRemoved: true},
  )

  // The wizard's own screen becomes the report and keeps a self-disappearing "Open wallet" button
  // rather than sending the wallet screen straight away.
  expect(e2e.tg.last('editMessageText')?.reply_markup).toEqual({
    inline_keyboard: [[{text: '👛 Open wallet', callback_data: staticCallback.openMenu}]],
  })

  expect(notificationTo(USER_B)).toContain('Sender: @user_a')
  expect(notificationTo(USER_B)).toMatch(/Balance: <b>21 sats(?: \(\$[^)]+\))?<\/b>/)
})

test('an invalid private-send amount can be corrected without restarting the flow', async () => {
  await seedSenderAndRecipient()
  e2e.tg.reply('getChat', {
    id: USER_B,
    type: 'private',
    username: 'user_b',
    first_name: 'User B',
  })
  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))

  const invalidInput = privateText('not-a-number')
  const invalidMessageId = invalidInput.message?.message_id
  if (invalidMessageId === undefined) throw new Error('Expected the invalid tip input message')
  await expectDelta(e2e, () => e2e.send(invalidInput), {
    db: {conversations: {changed: 1}},
    telegram: [{method: 'sendMessage', to: USER_A, text: /Invalid amount of sats/}],
  })

  const correctedInput = privateText(String(TIP_SATS))
  const telegramMark = e2e.tg.calls.length
  await e2e.send(correctedInput)
  expect(deletedMessageIdsSince(telegramMark)).toContain(invalidMessageId)
  expect(walletBalanceMsat(USER_B)).toBe(0)
  await expectInternalTransfer(
    () => e2e.send(confirmSendUpdate()),
    USER_B,
    '100002 wallet',
    [
      {method: 'answerCallbackQuery'},
      {method: 'editMessageReplyMarkup', to: USER_A},
      {method: 'sendChatAction', to: USER_A},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
      {method: 'editMessageText', to: USER_A, text: /You sent 21 sats(?: \(\$[^)]+\))? to @user_b/},
    ],
    {conversationRemoved: true},
  )
  expectNoErrors(e2e.logs)
})

test('a successful internal DM transfer emits one dm_transfer_sent', async () => {
  const events = recordPosthog(e2e)
  await seedSenderAndRecipient()
  replyWithRecipient()

  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(TIP_SATS)))
  expect(capturesOf(events, 'dm_transfer_sent')).toEqual([])
  await e2e.send(confirmSendUpdate())

  expect(capturesOf(events, 'dm_transfer_sent')).toEqual([
    {
      event: 'dm_transfer_sent',
      distinctId: String(USER_A),
      properties: {amount_sats: TIP_SATS, payment_method: 'internal'},
    },
  ])
  expect(walletBalanceMsat(USER_B)).toBe(TIP_SATS * 1000)
  expectNoErrors(e2e.logs)
})

test('replaying a finished internal DM transfer does not emit dm_transfer_sent again', async () => {
  const events = recordPosthog(e2e)
  await seedSenderAndRecipient()
  replyWithRecipient()

  await replayWizard(
    e2e,
    sendingToUser,
    [
      privateText('@user_b'),
      privateText(String(TIP_SATS)),
      () => privateCallback(confirmSendData(), {messageId: 7}),
    ],
    () => {
      expect(capturesOf(events, 'dm_transfer_sent')).toEqual([
        {
          event: 'dm_transfer_sent',
          distinctId: String(USER_A),
          properties: {amount_sats: TIP_SATS, payment_method: 'internal'},
        },
      ])
      expect(walletBalanceMsat(USER_B)).toBe(TIP_SATS * 1000)
    },
    privateCallback(staticCallback.sendToUser, {messageId: 7}),
  )
})

test('replaying a tipped send collects the donation and notifies once', async () => {
  await seedUser(e2e, {
    id: USER_A,
    username: 'user_a',
    firstName: 'User A',
    donationPercent: 10,
  })
  credit(USER_A, STARTING_BALANCE_SATS)
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  replyWithRecipient()
  const fee = 3

  await replayWizard(
    e2e,
    sendingToUser,
    [
      privateText('@user_b'),
      privateText(String(TIP_SATS)),
      () => privateCallback(confirmSendData(), {messageId: 7}),
    ],
    () => {
      expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: TIP_SATS, times: 1})
      expectPayoutsExactly(e2e.ln, {toWallet: 'fees wallet', sats: fee, times: 1})
      expect(receivedNotices(USER_B)).toHaveLength(1)
    },
    privateCallback(staticCallback.sendToUser, {messageId: 7}),
  )
  expectNoErrors(e2e.logs)
})

test('a donation after restart is still one fee and one notice', async () => {
  await e2e.dispose()
  e2e = await createE2E({mode: 'file'})
  await seedUser(e2e, {
    id: USER_A,
    username: 'user_a',
    firstName: 'User A',
    donationPercent: 10,
  })
  credit(USER_A, STARTING_BALANCE_SATS)
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  replyWithRecipient()

  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(TIP_SATS)))
  const confirmId = e2e.tg.lastMessageId('editMessageText')
  if (confirmId === undefined) throw new Error('Expected the send confirmation')
  await e2e.restart()
  const data = confirmSendData()
  await e2e.send(privateCallback(data, {messageId: confirmId}))

  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: TIP_SATS, times: 1})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees wallet', sats: 3, times: 1})
  expect(receivedNotices(USER_B)).toHaveLength(1)

  await e2e.restart()
  await e2e.send(privateCallback(data, {messageId: confirmId}))
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees wallet', sats: 3, times: 1})
  expect(receivedNotices(USER_B)).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('a failed recipient notice still shows the send and does not pay again', async () => {
  await seedSenderAndRecipient()
  replyWithRecipient()
  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(TIP_SATS)))
  const confirmId = e2e.tg.lastMessageId('editMessageText')
  if (confirmId === undefined) throw new Error('Expected the send confirmation')
  const data = confirmSendData()
  e2e.tg.fail('sendMessage', {error_code: 400, description: 'Bad Request: user not found'})
  await e2e.send(privateCallback(data, {messageId: confirmId}))

  const receipt = String(e2e.tg.last('editMessageText')?.text)
  expect(receipt).toMatch(/You sent 21 sats/)
  expect(receipt).toMatch(/The send succeeded/)
  expect(receipt).toMatch(/Do not send this amount again/)
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: TIP_SATS, times: 1})

  await e2e.send(privateCallback(data, {messageId: confirmId}))
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: TIP_SATS, times: 1})
})

test('a failed internal DM transfer does not emit dm_transfer_sent', async () => {
  const events = recordPosthog(e2e)
  await seedSenderAndRecipient()
  replyWithRecipient()
  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))
  e2e.ln.state.failNext(
    {
      method: 'POST',
      path: '/api/v1/payments',
      body: body => typeof body === 'object' && body !== null && Reflect.get(body, 'out') === true,
    },
    {status: 520, body: {status: 'failed', detail: 'Payment failed.'}},
  )

  await e2e.send(privateText(String(TIP_SATS)))
  expect(walletBalanceMsat(USER_B)).toBe(0)
  await e2e.send(confirmSendUpdate())

  expect(errorMessages()).toContain('Error paying invoice')
  expect(capturesOf(events, 'dm_transfer_sent')).toEqual([])
  expect(walletBalanceMsat(USER_A)).toBe(STARTING_BALANCE_SATS * 1000)
  expect(walletBalanceMsat(USER_B)).toBe(0)
})

test('a PostHog failure does not undo a completed internal DM transfer', async () => {
  recordPosthog(e2e)
  const posthog = e2e.container.posthog
  if (!posthog) throw new Error('Expected a recording PostHog client')
  const capture = posthog.capture.bind(posthog)
  posthog.capture = payload => {
    if (payload.event === 'dm_transfer_sent') throw new Error('posthog down')
    capture(payload)
  }
  await seedSenderAndRecipient()
  replyWithRecipient()

  await e2e.send(privateCallback(staticCallback.sendToUser))
  await e2e.send(privateText('@user_b'))
  await e2e.send(privateText(String(TIP_SATS)))
  await e2e.send(confirmSendUpdate())

  expect(e2e.tg.of('editMessageText').some(call => sentConfirmation.test(String(call.text)))).toBe(
    true,
  )
  expect(walletBalanceMsat(USER_B)).toBe(TIP_SATS * 1000)
  expectNoErrors(e2e.logs)
})

// --- Group recipient resolution ---

test('/tip with an amount and username pays that stored user', async () => {
  await seedSenderAndRecipient()

  await expectInternalTransfer(
    () => e2e.send(groupText('/tip 21 @user_b')),
    USER_B,
    '100002 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @user_b/},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
    ],
  )

  expect(notificationTo(USER_B)).toContain('Sender: @user_a')
  expect(notificationTo(USER_B)).toMatch(/Balance: <b>21 sats(?: \(\$[^)]+\))?<\/b>/)
})

// Clients append the bot username as soon as a group holds more than one bot.
test('/tip@this_bot pays exactly like a bare /tip', async () => {
  await seedSenderAndRecipient()

  await expectInternalTransfer(
    () => e2e.send(groupText('/tip@zap_gram_bot 21 @user_b')),
    USER_B,
    '100002 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @user_b/},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
    ],
  )
})

test('a mention of this bot pays like /tip, an unrelated mention is ignored', async () => {
  await seedSenderAndRecipient()

  await expectInternalTransfer(
    () => e2e.send(groupText('@zap_gram_bot 21 @user_b')),
    USER_B,
    '100002 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @user_b/},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
    ],
  )

  await expectDelta(e2e, () => e2e.send(groupText('@user_b 21 @user_a')), {telegram: []})
})

test('/tip addressed to another bot is left to that bot', async () => {
  await seedSenderAndRecipient()

  await expectDelta(e2e, () => e2e.send(groupText('/tip@other_bot 21 @user_b')), {telegram: []})
  expectNoErrors(e2e.logs)
})

test('replying to a user provisions their wallet and pays them', async () => {
  await seedSender()
  const update = groupReply(
    `/tip ${TIP_SATS}`,
    {text: 'A useful message', from: {id: USER_B, username: 'user_b', first_name: 'User B'}},
    {from: {id: USER_A, username: 'user_a'}},
  )

  await expectInternalTransfer(
    () => e2e.send(update),
    USER_B,
    '100002 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @user_b/},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
    ],
    {recipientAdded: true},
  )

  expect(groupConfirmation()?.reply_parameters).toEqual({
    message_id: update.message?.reply_to_message?.message_id,
  })
  expect(e2e.tg.last('sendMessage')?.chat_id).toBe(USER_B)
})

test('replying to a channel post pays the channel creator', async () => {
  await seedSender()
  const update = groupReplyToChannel(`/tip ${TIP_SATS}`, {
    from: {id: USER_A, username: 'user_a'},
  })

  await expectInternalTransfer(
    () => e2e.send(update),
    CHAT_OWNER,
    '777 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'getChatAdministrators'},
      {method: 'sendMessage', to: CHAT_GROUP, text: /author of this message/},
      {method: 'sendMessage', to: CHAT_OWNER, text: /You received 21 sats/},
    ],
    {recipientAdded: true},
  )

  expect(e2e.tg.last('getChatAdministrators')?.chat_id).toBe(CHAT_CHANNEL)
  expect(groupConfirmation()?.reply_parameters).toEqual({
    message_id: update.message?.reply_to_message?.message_id,
  })
})

test('/tip without arguments sends the default 21 sats to the group creator', async () => {
  await seedSender()

  await expectInternalTransfer(
    () => e2e.send(groupText('/tip', {from: {id: USER_A, username: 'user_a'}})),
    CHAT_OWNER,
    '777 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'getChatAdministrators'},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to the owner of this group/},
      {method: 'sendMessage', to: CHAT_OWNER, text: /You received 21 sats/},
    ],
    {recipientAdded: true},
  )
})

test('a mixed-case username resolves to the normalized stored username', async () => {
  await seedSenderAndRecipient()

  await expectInternalTransfer(
    () => e2e.send(groupText('/tip 21 @UsEr_B')),
    USER_B,
    '100002 wallet',
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @user_b/},
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
    ],
  )
})

// --- Non-identifiable senders (cannot debit a real wallet) ---

test('send-as channel tip is refused with a public temp message (no money moves)', async () => {
  await seedSenderAndRecipient()
  const beforeUsers = await e2e.db.select().from(usersTable)

  await expectDelta(e2e, () => sendAndWaitForTempMessage(groupTextAsChannel('/tip 21 @user_b')), {
    telegram: [
      {
        method: 'sendMessage',
        to: CHAT_GROUP,
        receiverUserId: null,
        text: /bot, channel, group, or anonymous profile/,
      },
      {method: 'deleteMessages', to: CHAT_GROUP},
    ],
  })

  // No fake channel-identity user row; existing users unchanged.
  expect(await e2e.db.select().from(usersTable)).toEqual(beforeUsers)
  expect(errorMessages()).toEqual(['Bot error'])
})

test('anonymous admin tip is refused with a public temp message (no money moves)', async () => {
  await seedSenderAndRecipient()

  await expectDelta(
    e2e,
    () => sendAndWaitForTempMessage(groupTextAsAnonymousAdmin('/tip 21 @user_b')),
    {
      telegram: [
        {
          method: 'sendMessage',
          to: CHAT_GROUP,
          receiverUserId: null,
          text: /bot, channel, group, or anonymous profile/,
        },
        {method: 'deleteMessages', to: CHAT_GROUP},
      ],
    },
  )

  expect(errorMessages()).toEqual(['Bot error'])
})

// --- Refused tips ---

test('a tip to the sender is refused without moving money', async () => {
  await seedSender()

  await expectRefusedTip(groupText('/tip 21 @user_a'), /can't send sats to yourself/, [
    {method: 'deleteMessage', to: CHAT_GROUP},
    {method: 'sendChatAction', to: CHAT_GROUP},
    {
      method: 'sendMessage',
      to: CHAT_GROUP,
      receiverUserId: USER_A,
      text: /can't send sats to yourself/,
    },
  ])
})

const botRecipients = [
  {label: 'a bot message', id: 200001, isBot: true},
  {label: 'a Telegram service message', id: 777000, isBot: false},
] as const

for (const recipient of botRecipients) {
  test(`a reply to ${recipient.label} is refused without moving money`, async () => {
    await seedSender()
    const update = groupReply(
      `/tip ${TIP_SATS}`,
      {
        text: 'Automated message',
        from: {
          id: recipient.id,
          is_bot: recipient.isBot,
          username: 'automated_account',
          first_name: 'Automated account',
        },
      },
      {from: {id: USER_A, username: 'user_a'}},
    )

    await expectRefusedTip(update, /can't send sats to bots/, [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {
        method: 'sendMessage',
        to: CHAT_GROUP,
        receiverUserId: USER_A,
        text: /can't send sats to bots/,
      },
    ])
  })
}

// Platform bot (this bot) tips route to ADMIN_TELEGRAM_IDS[0] — separate E2E world with admins set.
test('replying to this bot pays the configured admin wallet', async () => {
  await e2e.dispose()
  e2e = await createE2E({env: {ADMIN_TELEGRAM_IDS: String(OWNER)}})
  await seedSender()
  const update = groupReply(
    `/tip ${TIP_SATS}`,
    {
      text: 'ZapGram says hi',
      from: {
        id: 1,
        is_bot: true,
        username: 'zap_gram_bot',
        first_name: 'ZapGram',
      },
    },
    {from: {id: USER_A, username: 'user_a'}},
  )

  await expectInternalTransfer(
    () => e2e.send(update),
    OWNER,
    `${OWNER} wallet`,
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @zap_gram_bot/},
      {method: 'sendMessage', to: OWNER, text: /You received 21 sats/},
    ],
    {recipientAdded: true},
  )
})

test('/tip @zap_gram_bot pays the configured admin wallet', async () => {
  await e2e.dispose()
  e2e = await createE2E({env: {ADMIN_TELEGRAM_IDS: String(OWNER)}})
  await seedSender()

  await expectInternalTransfer(
    () => e2e.send(groupText('/tip 21 @zap_gram_bot', {from: {id: USER_A, username: 'user_a'}})),
    OWNER,
    `${OWNER} wallet`,
    [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {method: 'sendMessage', to: CHAT_GROUP, text: /sent 21 sats to @zap_gram_bot/},
      {method: 'sendMessage', to: OWNER, text: /You received 21 sats/},
    ],
    {recipientAdded: true},
  )
})

test('replying to this bot without ADMIN_TELEGRAM_IDS is refused', async () => {
  await seedSender()
  const update = groupReply(
    `/tip ${TIP_SATS}`,
    {
      text: 'ZapGram says hi',
      from: {
        id: 1,
        is_bot: true,
        username: 'zap_gram_bot',
        first_name: 'ZapGram',
      },
    },
    {from: {id: USER_A, username: 'user_a'}},
  )

  await expectRefusedTip(update, /can't send sats to bots/, [
    {method: 'deleteMessage', to: CHAT_GROUP},
    {method: 'sendChatAction', to: CHAT_GROUP},
    {
      method: 'sendMessage',
      to: CHAT_GROUP,
      receiverUserId: USER_A,
      text: /can't send sats to bots/,
    },
  ])
})

test('an unknown username is refused without creating a wallet', async () => {
  await seedSender()

  await expectRefusedTip(groupText('/tip 21 @missing_user'), /doesn't have a ZapGram wallet/, [
    {method: 'deleteMessage', to: CHAT_GROUP},
    {method: 'sendChatAction', to: CHAT_GROUP},
    {
      method: 'sendMessage',
      to: CHAT_GROUP,
      receiverUserId: USER_A,
      text: /doesn't have a ZapGram wallet/,
    },
  ])
})

test('a group with no discoverable creator reports that no recipient was specified', async () => {
  await seedSender()
  e2e.tg.reply('getChatAdministrators', [])

  await expectRefusedTip(groupText('/tip'), /recipient is not specified/, [
    {method: 'deleteMessage', to: CHAT_GROUP},
    {method: 'sendChatAction', to: CHAT_GROUP},
    {method: 'getChatAdministrators'},
    {
      method: 'sendMessage',
      to: CHAT_GROUP,
      receiverUserId: USER_A,
      text: /recipient is not specified/,
    },
  ])
})

test('an insufficient balance is refused before an invoice is created', async () => {
  await seedSenderAndRecipient({senderBalanceSats: TIP_SATS - 1})

  await expectRefusedTip(groupText('/tip 21 @user_b'), /Insufficient funds/, [
    {method: 'deleteMessage', to: CHAT_GROUP},
    {method: 'sendChatAction', to: CHAT_GROUP},
    {method: 'sendMessage', to: CHAT_GROUP, receiverUserId: USER_A, text: /Insufficient funds/},
  ])
})

// --- Ephemeral /tip command ---

test('an ephemeral /tip deletes the command and still confirms publicly', async () => {
  await seedSenderAndRecipient()

  await expectInternalTransfer(
    () => e2e.send(groupEphemeralCommand('/tip 21 @user_b')),
    USER_B,
    '100002 wallet',
    [
      {method: 'deleteEphemeralMessage', to: CHAT_GROUP},
      {method: 'sendChatAction', to: CHAT_GROUP},
      {
        method: 'sendMessage',
        to: CHAT_GROUP,
        receiverUserId: null,
        text: /sent 21 sats to @user_b/,
      },
      {method: 'sendMessage', to: USER_B, text: /You received 21 sats/},
    ],
  )
})

test('an ephemeral /tip that fails deletes the command and answers its sender', async () => {
  await seedSenderAndRecipient({senderBalanceSats: TIP_SATS - 1})

  await expectRefusedTip(groupEphemeralCommand('/tip 21 @user_b'), /Insufficient funds/, [
    {method: 'deleteEphemeralMessage', to: CHAT_GROUP},
    {method: 'sendChatAction', to: CHAT_GROUP},
    {method: 'sendMessage', to: CHAT_GROUP, receiverUserId: USER_A, text: /Insufficient funds/},
  ])
})

test('an invalid /tip command is deleted and answered only to its sender', async () => {
  await seedSender()

  await expectDelta(e2e, () => e2e.send(groupText('/tip twenty @user_b')), {
    telegram: [
      {method: 'deleteMessage', to: CHAT_GROUP},
      {
        method: 'sendMessage',
        to: CHAT_GROUP,
        receiverUserId: USER_A,
        text: /Invalid command usage/,
      },
    ],
  })

  expectNoErrors(e2e.logs)
})

test('a zero-sat tip is silently discarded after deleting the command', async () => {
  await seedSenderAndRecipient()

  await expectDelta(e2e, () => e2e.send(groupText('/tip 0 @user_b')), {
    telegram: [{method: 'deleteMessage', to: CHAT_GROUP}],
  })

  expectNoErrors(e2e.logs)
})

// --- Command identity and delivery age ---

for (const ephemeral of [true, false]) {
  const kind = ephemeral ? 'ephemeral' : 'ordinary'
  test(`redelivered ${kind} tips pay once across restart`, async () => {
    await e2e.dispose()
    e2e = await createE2E({mode: 'file', env: {LOG_LEVEL: 'info'}})
    await seedSenderAndRecipient()
    const make = ephemeral ? groupEphemeralCommand : groupText
    const update = make('/tip 21 @user_b')
    await e2e.send(update)
    await e2e.restart()
    const mark = e2e.tg.of('sendMessage').length
    await e2e.send({...update, update_id: update.update_id + 10000})

    expect(e2e.tg.of('sendMessage')).toHaveLength(mark)
    expect(await e2e.db.select().from(tipCommandsTable)).toHaveLength(1)
    const metadata = {
      chatId: CHAT_GROUP,
      message_id: update.message?.message_id,
      ...(ephemeral ? {ephemeral_message_id: update.message?.ephemeral_message_id} : {}),
      date: update.message?.date,
    }
    expect(e2e.logs.find(log => log.msg === 'Duplicate tip command skipped')).toMatchObject({
      ...metadata,
      level: 'info',
    })
    expect(e2e.logs.find(log => log.msg === 'Tip sent')).toMatchObject(metadata)
    expectTipPayouts(1)
    expectNoErrors(e2e.logs)
  })
}

for (const changed of ['date', 'id'] as const) {
  test(`ephemeral tips with different ${changed} pay separately`, async () => {
    await seedSenderAndRecipient()
    const update = groupEphemeralCommand('/tip 21 @user_b')
    const message = update.message
    if (!message) throw new Error('Expected a tip message')
    const nextMessage = {
      ...message,
      ...(changed === 'date'
        ? {date: message.date - 1}
        : {ephemeral_message_id: (message.ephemeral_message_id ?? 0) + 1}),
    }
    await e2e.send(update)
    await e2e.send({...update, update_id: update.update_id + 10000, message: nextMessage})
    expect(await e2e.db.select().from(tipCommandsTable)).toHaveLength(2)
    expectTipPayouts(2)
    expectNoErrors(e2e.logs)
  })
}

test('concurrent redeliveries of an ephemeral tip pay once', async () => {
  await seedSenderAndRecipient()
  const update = groupEphemeralCommand('/tip 21 @user_b')
  await Promise.all([e2e.send(update), e2e.send({...update, update_id: update.update_id + 10000})])
  expectTipPayouts(1)
  expectNoErrors(e2e.logs)
})

test('a failed tip keeps its claim even after the sender is funded', async () => {
  await seedSenderAndRecipient({senderBalanceSats: 0})
  const update = groupEphemeralCommand('/tip 21 @user_b')
  await e2e.send(update)
  credit(USER_A, STARTING_BALANCE_SATS)
  const mark = e2e.tg.of('sendMessage').length
  await e2e.send({...update, update_id: update.update_id + 10000})
  expect(e2e.tg.of('sendMessage')).toHaveLength(mark)
  expect(await e2e.db.select().from(tipCommandsTable)).toHaveLength(1)
  expectTipPayouts(0)
})

test('tips older than 120 seconds are silently rejected', async () => {
  e2e.container.log.level = 'info'
  await seedSenderAndRecipient()
  const update = groupEphemeralCommand('/tip 21 @user_b')
  if (!update.message) throw new Error('Expected a tip message')
  update.message.date = Math.floor(Date.now() / 1000) - 121
  await expectDelta(e2e, () => e2e.send(update), {})
  expect(e2e.logs.find(log => log.msg === 'Stale tip command skipped')).toMatchObject({
    level: 'warn',
    date: update.message.date,
    ephemeral_message_id: update.message.ephemeral_message_id,
  })
  expectTipPayouts(0)
  expectNoErrors(e2e.logs)
})

// --- One-time offer to turn on donations after a tip ---

async function seedOfferSender(
  opts: {donationPercent?: number; offerShown?: boolean; scope?: 'tips' | 'all'} = {},
) {
  await seedUser(e2e, {
    id: USER_A,
    username: 'user_a',
    firstName: 'User A',
    donationPercent: opts.donationPercent ?? 0,
    donationScope: opts.scope ?? 'tips',
    ...(opts.offerShown ? {donationOfferShownAt: new Date()} : {}),
  })
  credit(USER_A, STARTING_BALANCE_SATS)
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
  e2e.tg.ephemeralReplies = true
}

function donationOffers(): Record<string, unknown>[] {
  return e2e.tg.of('sendMessage').filter(call => /Support ZapGram/.test(String(call.text)))
}

function offerButtons(offer: Record<string, unknown> | undefined): string[] {
  const markup = offer?.reply_markup as {inline_keyboard: {callback_data: string}[][]} | undefined
  return (markup?.inline_keyboard ?? []).flat().map(button => button.callback_data)
}

test('a user with donations off sees the offer once after a tip, and only they see it', async () => {
  await seedOfferSender()
  const events = recordPosthog(e2e)

  await e2e.send(groupText('/tip 21 @user_b'))

  const [offer, ...rest] = donationOffers()
  expect(rest).toEqual([])
  expect(offer?.chat_id).toBe(CHAT_GROUP)
  // Addressed to the sender alone: no plain group message carries it.
  expect(offer?.receiver_user_id).toBe(USER_A)
  expect(offerButtons(offer)).toEqual([
    'donation-offer:1',
    'donation-offer:5',
    'donation-offer:10',
    'donation-offer:skip',
  ])
  expect(String(offer?.text)).toContain('Only you see this note')
  // It comes after the confirmation and the recipient's notice.
  const texts = e2e.tg.of('sendMessage').map(call => String(call.text))
  expect(texts.findIndex(text => /Support ZapGram/.test(text))).toBe(texts.length - 1)
  expect((await e2e.container.users.findById(USER_A))?.donationOfferShownAt).toBeInstanceOf(Date)
  expect(capturesOf(events, 'donation_offer_shown')).toHaveLength(1)
  expect(capturesOf(events, 'donation_offer_shown')[0]?.properties).toMatchObject({
    source: 'tip',
    offered_percents: [1, 5, 10],
  })
  expectTipPayouts(1)
  expectNoErrors(e2e.logs)
})

test('the offer names what the percent covers: tips only, or tips and invoice payments', async () => {
  await seedOfferSender({scope: 'tips'})
  await e2e.send(groupText('/tip 21 @user_b'))
  expect(String(donationOffers()[0]?.text)).toMatch(/on top of your tips\. It never/)
})

test('an old user with scope «all» is told the percent also covers invoice payments', async () => {
  await seedOfferSender({scope: 'all'})
  await e2e.send(groupText('/tip 21 @user_b'))
  expect(String(donationOffers()[0]?.text)).toMatch(/your tips and invoice payments\. It never/)
})

test('the offer is not shown again after a second tip', async () => {
  await seedOfferSender()

  await e2e.send(groupText('/tip 21 @user_b'))
  await e2e.send(groupText('/tip 21 @user_b'))

  expect(donationOffers()).toHaveLength(1)
  expectTipPayouts(2)
})

test('a user whose donation is already on never sees the offer', async () => {
  await seedOfferSender({donationPercent: 5})
  const events = recordPosthog(e2e)

  await e2e.send(groupText('/tip 21 @user_b'))

  expect(donationOffers()).toHaveLength(0)
  expect(capturesOf(events, 'donation_offer_shown')).toHaveLength(0)
  expect((await e2e.container.users.findById(USER_A))?.donationOfferShownAt).toBeNull()
})

test('a refused tip does not use up the offer', async () => {
  await seedOfferSender()

  await e2e.send(groupText('/tip 5000 @user_b'))

  expect(donationOffers()).toHaveLength(0)
  expect((await e2e.container.users.findById(USER_A))?.donationOfferShownAt).toBeNull()
})

test('choosing a percent saves it like /donate, confirms privately and applies to the next tip', async () => {
  await seedOfferSender()
  const events = recordPosthog(e2e)
  await e2e.send(groupText('/tip 21 @user_b'))
  const ephemeralId = (e2e.tg.lastResult('sendMessage') as {ephemeral_message_id: number})
    .ephemeral_message_id

  await e2e.send(
    groupEphemeralCallback('donation-offer:5', {
      from: {id: USER_A, username: 'user_a'},
      ephemeralMessageId: ephemeralId,
    }),
  )

  expect((await e2e.container.users.findById(USER_A))?.donationPercent).toBe(5)
  expect(e2e.tg.last('answerCallbackQuery')?.text).toMatch(/Auto % set to 5%/)
  // The offer is replaced by the short answer, in place and only for its receiver.
  expect(e2e.tg.last('editEphemeralMessageText')).toMatchObject({
    chat_id: CHAT_GROUP,
    receiver_user_id: USER_A,
    ephemeral_message_id: ephemeralId,
    reply_markup: {inline_keyboard: []},
  })
  expect(capturesOf(events, 'donation_percent_set')[0]?.properties).toMatchObject({
    donation_percent: 5,
    previous_donation_percent: 0,
    source: 'tip_offer',
  })
  expect(capturesOf(events, 'donation_offer_answered')[0]?.properties).toMatchObject({
    answer: 'percent',
    donation_percent: 5,
  })

  const donationsBefore = (await e2e.db.select().from(donationsTable)).length
  await e2e.send(groupText('/tip 100 @user_b'))
  expect((await e2e.db.select().from(donationsTable)).length).toBe(donationsBefore + 1)
  expect(donationOffers()).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('«Not now» closes the offer, keeps donations off and is never asked again', async () => {
  await seedOfferSender()
  const events = recordPosthog(e2e)
  await e2e.send(groupText('/tip 21 @user_b'))

  await e2e.send(
    groupEphemeralCallback('donation-offer:skip', {from: {id: USER_A, username: 'user_a'}}),
  )

  const user = await e2e.container.users.findById(USER_A)
  expect(user?.donationPercent).toBe(0)
  expect(user?.donationOfferShownAt).toBeInstanceOf(Date)
  expect(e2e.tg.last('answerCallbackQuery')?.text).toMatch(/Okay, no problem/)
  expect(capturesOf(events, 'donation_offer_answered')[0]?.properties).toMatchObject({
    answer: 'not_now',
  })
  expect(capturesOf(events, 'donation_percent_set')).toHaveLength(0)

  await e2e.send(groupText('/tip 21 @user_b'))
  expect(donationOffers()).toHaveLength(1)
  expectNoErrors(e2e.logs)
})

test('an offer Telegram would not keep private is deleted and offered again on a later tip', async () => {
  await seedOfferSender()
  // Telegram answers with an ordinary message (no ephemeral id): the whole group could read it.
  e2e.tg.ephemeralReplies = false

  await e2e.send(groupText('/tip 21 @user_b'))

  const offerMessageId = e2e.tg.lastMessageId('sendMessage')
  expect(donationOffers()).toHaveLength(1)
  expect(e2e.tg.of('deleteMessage').some(call => Number(call.message_id) === offerMessageId)).toBe(
    true,
  )
  expect((await e2e.container.users.findById(USER_A))?.donationOfferShownAt).toBeNull()

  e2e.tg.ephemeralReplies = true
  await e2e.send(groupText('/tip 21 @user_b'))
  expect((await e2e.container.users.findById(USER_A))?.donationOfferShownAt).toBeInstanceOf(Date)
})

// --- Slow LNbits and repeated commands ---

const SLOW_PAY_MS = 500
const PROGRESS_HINT_MS = 100

async function slowLnbitsWorld(): Promise<void> {
  await e2e.dispose()
  e2e = await createE2E({
    env: {LOG_LEVEL: 'info', TIP_PROGRESS_HINT_MS: String(PROGRESS_HINT_MS)},
  })
  await seedSenderAndRecipient()
  e2e.ln.state.delayAlways(
    {method: 'POST', path: '/api/v1/payments', body: body => bodyIsOutgoing(body)},
    SLOW_PAY_MS,
  )
}

function bodyIsOutgoing(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'out' in body && body.out === true
}

function sendingHints(): Record<string, unknown>[] {
  return e2e.tg.of('sendMessage').filter(payload => /Sending 21 sats/.test(String(payload.text)))
}

test('a slow LNbits transfer shows the sender at once that the tip is being sent', async () => {
  await slowLnbitsWorld()

  const tip = e2e.send(groupText('/tip 21 @user_b'))
  for (let attempt = 0; attempt < 100 && sendingHints().length === 0; attempt++) await Bun.sleep(10)

  // The hint is out while the transfer is still running: nothing has moved, nothing is confirmed.
  expect(sendingHints()).toHaveLength(1)
  expect(sendingHints()[0]?.receiver_user_id).toBe(USER_A)
  expect(walletBalanceMsat(USER_B)).toBe(0)
  expect(e2e.tg.of('sendMessage').some(call => /sent 21 sats/.test(String(call.text)))).toBe(false)

  await tip

  const texts = e2e.tg.of('sendMessage').map(call => String(call.text))
  const hintAt = texts.findIndex(text => /Sending 21 sats/.test(text))
  const confirmedAt = texts.findIndex(text => /sent 21 sats to @user_b/.test(text))
  expect(hintAt).toBeGreaterThanOrEqual(0)
  expect(confirmedAt).toBeGreaterThan(hintAt)
  expectTipPayouts(1)
  expectNoErrors(e2e.logs)
})

test('a tip that is not slow never shows the sending hint', async () => {
  await e2e.dispose()
  e2e = await createE2E({env: {TIP_PROGRESS_HINT_MS: '1000'}})
  await seedSenderAndRecipient()

  await e2e.send(groupText('/tip 21 @user_b'))
  // A hint scheduled and not cancelled would still be pending when it is due.
  await Bun.sleep(1100)

  expect(sendingHints()).toHaveLength(0)
  expectTipPayouts(1)
})

test('step timings of a slow tip show which step stalled', async () => {
  await slowLnbitsWorld()

  await e2e.send(groupText('/tip 21 @user_b'))

  const timed = e2e.logs.find(log => log.msg === 'Tip timings') as
    | {timings?: Record<string, number>}
    | undefined
  const timings = timed?.timings ?? {}
  expect(Object.keys(timings)).toEqual(
    expect.arrayContaining([
      'resolve_recipient_ms',
      'sender_wallet_ms',
      'recipient_wallet_ms',
      'invoice_ms',
      'pay_ms',
      'confirm_ms',
      'donation_ms',
      'notify_recipient_ms',
      'total_ms',
    ]),
  )
  expect(timings.pay_ms).toBeGreaterThanOrEqual(SLOW_PAY_MS - 50)
  expect(timings.invoice_ms).toBeLessThan(SLOW_PAY_MS)
  expect(timings.total_ms).toBeGreaterThanOrEqual(timings.pay_ms ?? Number.POSITIVE_INFINITY)
  expectNoErrors(e2e.logs)
})

test('the group confirmation does not wait for the recipient notice or its USD rate', async () => {
  await e2e.dispose()
  e2e = await createE2E()
  await seedSenderAndRecipient()
  e2e.ln.state.delayAlways({method: 'GET', path: '/api/v1/rate/USD'}, SLOW_PAY_MS)

  const tip = e2e.send(groupText('/tip 21 @user_b'))
  const confirmed = () =>
    e2e.tg.of('sendMessage').some(call => /sent 21 sats to @user_b/.test(String(call.text)))
  for (let attempt = 0; attempt < 100 && !confirmed(); attempt++) await Bun.sleep(10)

  // The recipient's notice needs the (slow) rate, so it is still to come when the group is told.
  expect(confirmed()).toBe(true)
  expect(receivedNotices(USER_B)).toHaveLength(0)

  await tip
  expect(receivedNotices(USER_B)).toHaveLength(1)
  expectTipPayouts(1)
  expectNoErrors(e2e.logs)
})

test('a second /tip while the first is still sending is refused and debits nothing', async () => {
  await slowLnbitsWorld()

  const first = e2e.send(groupText('/tip 21 @user_b'))
  await Bun.sleep(100)
  const second = e2e.send(groupText('/tip 21 @user_b'))
  await Promise.all([first, second])

  expectTipPayouts(1)
  const refusals = e2e.tg
    .of('sendMessage')
    .filter(call => /previous tip is still being sent/.test(String(call.text)))
  expect(refusals).toHaveLength(1)
  expect(refusals[0]?.receiver_user_id).toBe(USER_A)
  expect(receivedNotices(USER_B)).toHaveLength(1)
  expect(
    e2e.logs.find(log => log.msg === 'Tip skipped: previous tip of this sender is in flight'),
  ).toBeDefined()
  expectNoErrors(e2e.logs)
})

test('the same sender can tip again once a slow tip is done', async () => {
  await slowLnbitsWorld()

  const first = e2e.send(groupText('/tip 21 @user_b'))
  await Bun.sleep(100)
  await first
  await e2e.send(groupText('/tip 21 @user_b'))

  expectTipPayouts(2)
  expect(
    e2e.tg
      .of('sendMessage')
      .filter(call => /previous tip is still being sent/.test(String(call.text))),
  ).toHaveLength(0)
  expectNoErrors(e2e.logs)
})

test('a failed tip releases the sender, so the next one is not refused', async () => {
  await e2e.dispose()
  e2e = await createE2E()
  await seedSenderAndRecipient({senderBalanceSats: 5})

  await e2e.send(groupText('/tip 21 @user_b'))
  credit(USER_A, 100)
  await e2e.send(groupText('/tip 21 @user_b'))

  expect(
    e2e.tg
      .of('sendMessage')
      .filter(call => /previous tip is still being sent/.test(String(call.text))),
  ).toHaveLength(0)
  expect(walletBalanceMsat(USER_B)).toBe(TIP_SATS * 1000)
})

function expectTipPayouts(times: number): void {
  expectPayoutsExactly(e2e.ln, {toWallet: '100002 wallet', sats: TIP_SATS, times})
  expectPayoutsExactly(e2e.ln, {toWallet: 'fees wallet', sats: TIP_SATS, times: 0})
  expect(e2e.ln.state.payments.filter(payment => payment.out)).toHaveLength(times)
  expect(walletBalanceMsat(USER_B)).toBe(times * TIP_SATS * 1000)
  expect(walletBalanceMsat(USER_A)).toBe((STARTING_BALANCE_SATS - times * TIP_SATS) * 1000)
}

// --- Building and checking the world ---

async function seedSender(balanceSats = STARTING_BALANCE_SATS): Promise<void> {
  // The one-time donation offer has its own scenarios below; the other tips run without it.
  await seedUser(e2e, {
    id: USER_A,
    username: 'user_a',
    firstName: 'User A',
    donationOfferShownAt: new Date(),
  })
  credit(USER_A, balanceSats)
}

async function seedSenderAndRecipient(opts: {senderBalanceSats?: number} = {}): Promise<void> {
  await seedSender(opts.senderBalanceSats ?? STARTING_BALANCE_SATS)
  await seedUser(e2e, {id: USER_B, username: 'user_b', firstName: 'User B'})
}

async function expectInternalTransfer(
  action: () => Promise<void>,
  recipientId: number,
  recipientWallet: string,
  telegram: TelegramExpectation[],
  opts: {recipientAdded?: boolean; conversationRemoved?: boolean} = {},
): Promise<void> {
  const before = await snapshot(e2e)
  await expectDelta(e2e, action, {
    db: {
      ...(opts.recipientAdded ? {users: {added: 1}} : {}),
      ...(opts.conversationRemoved ? {conversations: {removed: 1}} : {}),
      tipCommands: {added: opts.conversationRemoved ? 0 : 1},
      dmTransfers: {added: opts.conversationRemoved ? 1 : 0},
    },
    lnbits: {
      balances: {'100001 wallet': -TIP_SATS, [recipientWallet]: TIP_SATS},
      payments: [
        {out: false, sats: TIP_SATS, times: 1},
        {out: true, sats: TIP_SATS, times: 1},
      ],
    },
    telegram,
  })

  expectLedgerBalanced(before, await snapshot(e2e))
  expectPayoutsExactly(e2e.ln, {toWallet: recipientWallet, sats: TIP_SATS, times: 1})
  expect(e2e.ln.state.wallets.find(wallet => wallet.name === recipientWallet)?.balanceMsat).toBe(
    TIP_SATS * 1000,
  )
  expect(e2e.tg.of('sendMessage').some(call => Number(call.chat_id) === recipientId)).toBe(true)
  expectNoErrors(e2e.logs)
}

async function expectRefusedTip(
  update: TestUpdate,
  errorText: RegExp,
  telegram: TelegramExpectation[],
): Promise<void> {
  await expectDelta(e2e, () => e2e.send(update), {
    db: {tipCommands: {added: 1}},
    telegram,
  })
  expect(e2e.tg.of('sendMessage').some(call => errorText.test(String(call.text)))).toBe(true)
  expect(errorMessages()).toEqual(['Bot error'])
}

async function sendAndWaitForTempMessage(update: TestUpdate): Promise<void> {
  const previousDeletes = e2e.tg.of('deleteMessages').length
  await e2e.send(update)
  for (let attempt = 0; attempt < 200; attempt++) {
    if (e2e.tg.of('deleteMessages').length > previousDeletes) return
    await Bun.sleep(5)
  }
  throw new Error('The temporary error message was never deleted')
}

function receivedNotices(userId: number): Record<string, unknown>[] {
  return e2e.tg
    .of('sendMessage')
    .filter(
      payload => Number(payload.chat_id) === userId && String(payload.text).includes('received'),
    )
}

function notificationTo(userId: number): string {
  const call = e2e.tg
    .of('sendMessage')
    .find(
      payload => Number(payload.chat_id) === userId && String(payload.text).includes('received'),
    )
  if (!call) throw new Error(`No tip notification was sent to ${userId}`)
  return String(call.text)
}

function groupConfirmation(): Record<string, unknown> | undefined {
  return e2e.tg
    .of('sendMessage')
    .find(
      payload => Number(payload.chat_id) === CHAT_GROUP && String(payload.text).includes('sent'),
    )
}

const sentConfirmation = /You sent 21 sats(?: \(\$[^)]+\))? to @user_b/

function confirmSendData(payload = e2e.tg.last('editMessageText')): string {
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

function confirmSendUpdate(): TestUpdate {
  const messageId = e2e.tg.lastMessageId('editMessageText')
  if (messageId === undefined) throw new Error('Expected the send confirmation')
  return privateCallback(confirmSendData(), {messageId})
}

function replyWithRecipient(): void {
  e2e.tg.reply('getChat', {
    id: USER_B,
    type: 'private',
    username: 'user_b',
    first_name: 'User B',
  })
}

function walletBalanceMsat(userId: number): number {
  const lnUser = e2e.ln.state.getUserByUsername(String(userId))
  const wallet = lnUser ? e2e.ln.state.walletsOfUser(lnUser.id)[0] : undefined
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  return wallet.balanceMsat
}

function credit(userId: number, sats: number): void {
  const lnUser = e2e.ln.state.ensureUser(String(userId))
  const wallet = e2e.ln.state.walletsOfUser(lnUser.id)[0]
  if (!wallet) throw new Error(`Fake LNbits wallet not found for user ${userId}`)
  e2e.ln.state.credit(wallet.id, sats * 1000)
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
