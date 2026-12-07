import {afterEach, beforeEach, expect, test} from 'bun:test'
import {setWebhook} from '@infra/telegram/webhook.js'
import {expectNoErrors, expectWorldUnchanged} from '../asserts.js'
import {CHAT_CHANNEL, CHAT_GROUP, OWNER, USER_A} from '../fixtures/ids.js'
import {seedChat, seedSubscription, seedUser} from '../fixtures/seed.js'
import {chatJoinRequest, chatMember, myChatMember, privateCommand} from '../fixtures/updates.js'
import {createE2E, type E2E} from '../harness.js'
import {type RecordedCapture, recordPosthog} from '../record-posthog.js'
import {expectLedgerBalanced, snapshot} from '../state.js'
import {scenarioCoverage} from './coverage.js'

export const COVERS = scenarioCoverage['chat-member']

/**
 * `chat_member` is analytics only: it records who let a member into a paid chat (the bot after
 * payment, an admin, or an invite link) and never grants, revokes or replies.
 */

const ADMIN_ID = 100777
const INVITE_URL = 'https://t.me/+secretInviteHash'

let e2e: E2E

beforeEach(async () => {
  e2e = await createE2E()
  await seedUser(e2e, {id: OWNER, username: 'chat_owner', firstName: 'Chat Owner'})
  await seedUser(e2e, {id: USER_A, username: 'applicant', firstName: 'Applicant'})
})

afterEach(async () => {
  await e2e.dispose()
})

function activeChat(overrides: {id?: number; type?: 'supergroup' | 'channel'} = {}) {
  return seedChat(e2e, {ownerId: OWNER, status: 'active', ...overrides})
}

/** Nothing personal may ride along, and no generic per-update event may accompany the event. */
function expectOnlyAnonymousJoinEvent(events: RecordedCapture[]) {
  expect(events.map(event => event.event)).toEqual(['chat_member_joined'])
  const text = JSON.stringify(events)
  for (const secret of [
    'applicant',
    'Applicant',
    'User A',
    'user_a',
    'E2E Group',
    'E2E paid chat',
    'ZapGram',
    'zap_gram_bot',
    'chat_admin',
    'other_bot',
    'secretInviteHash',
  ]) {
    expect(text).not.toContain(secret)
  }
  expect(events[0]?.properties).not.toHaveProperty('$set')
  expect(events[0]?.properties).not.toHaveProperty('$set_once')
}

test('the bot approving after payment is recorded as from=bot, paid through the bot', async () => {
  await activeChat()
  await seedSubscription(e2e, {userId: USER_A, chatId: CHAT_GROUP})
  const events = recordPosthog(e2e)
  const before = await snapshot(e2e)

  await e2e.send(chatMember('supergroup', {viaJoinRequest: true}))

  expect(events).toEqual([
    {
      event: 'chat_member_joined',
      distinctId: String(USER_A),
      properties: {
        chat_id: CHAT_GROUP,
        chat_type: 'supergroup',
        from: 'bot',
        via_join_request: true,
        new_status: 'member',
        paid_through_bot: true,
      },
    },
  ])
  expectOnlyAnonymousJoinEvent(events)
  // Analytics only: no reply, no state change, no money moved.
  const after = await snapshot(e2e)
  expectWorldUnchanged(before, after)
  expectLedgerBalanced(before, after)
  expect(e2e.tg.calls).toEqual([])
  expectNoErrors(e2e.logs)
})

test('an admin approving a request without a subscription is recorded with the admin id', async () => {
  await activeChat()
  const events = recordPosthog(e2e)

  await e2e.send(
    chatMember('supergroup', {
      actor: {id: ADMIN_ID, username: 'chat_admin'},
      viaJoinRequest: true,
    }),
  )

  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    event: 'chat_member_joined',
    // The member, not the admin who acted.
    distinctId: String(USER_A),
    properties: {from: ADMIN_ID, via_join_request: true, paid_through_bot: false},
  })
  expectOnlyAnonymousJoinEvent(events)
  // The admin is not provisioned as a user just for approving someone.
  expect(await e2e.container.users.findById(ADMIN_ID)).toBeUndefined()
  expect(e2e.tg.calls).toEqual([])
  expectNoErrors(e2e.logs)
})

test('a join by invite link reports the link name and creator, never the URL', async () => {
  await activeChat()
  const events = recordPosthog(e2e)

  await e2e.send(
    chatMember('supergroup', {
      actor: {id: USER_A},
      inviteLink: {name: 'Podcast listeners', creatorId: ADMIN_ID, url: INVITE_URL},
    }),
  )

  expect(events).toHaveLength(1)
  expect(events[0]?.properties).toMatchObject({
    from: USER_A,
    via_join_request: false,
    invite_link_name: 'Podcast listeners',
    invite_link_creator_id: ADMIN_ID,
    paid_through_bot: false,
  })
  expectOnlyAnonymousJoinEvent(events)
  // The link must not reach the logs either.
  expect(JSON.stringify(e2e.logs)).not.toContain('secretInviteHash')
  expectNoErrors(e2e.logs)
})

test('another bot approving is recorded with that bot id, not from=bot', async () => {
  await activeChat()
  const events = recordPosthog(e2e)
  const otherBotId = 700

  await e2e.send(
    chatMember('supergroup', {
      actor: {id: otherBotId, is_bot: true, username: 'other_bot'},
      viaJoinRequest: true,
    }),
  )

  expect(events).toHaveLength(1)
  expect(events[0]?.properties).toMatchObject({from: otherBotId, via_join_request: true})
  expect(events[0]?.properties?.from).not.toBe('bot')
  expectOnlyAnonymousJoinEvent(events)
})

test('an invite link that requires approval is recorded as a join request', async () => {
  await activeChat()
  const events = recordPosthog(e2e)

  await e2e.send(
    chatMember('supergroup', {
      actor: {id: ADMIN_ID},
      inviteLink: {
        name: 'Waitlist',
        creatorId: ADMIN_ID,
        url: INVITE_URL,
        createsJoinRequest: true,
      },
    }),
  )

  expect(events[0]?.properties).toMatchObject({
    from: ADMIN_ID,
    via_join_request: true,
    invite_link_name: 'Waitlist',
    invite_link_creator_id: ADMIN_ID,
  })
  expectOnlyAnonymousJoinEvent(events)
})

test('a channel join is recorded', async () => {
  await activeChat({id: CHAT_CHANNEL, type: 'channel'})
  const events = recordPosthog(e2e)

  await e2e.send(chatMember('channel', {viaJoinRequest: true}))

  expect(events).toHaveLength(1)
  expect(events[0]?.properties).toMatchObject({chat_id: CHAT_CHANNEL, chat_type: 'channel'})
})

for (const status of ['inactive', 'no_access'] as const) {
  test(`a join in a ${status} chat is not recorded`, async () => {
    await seedChat(e2e, {ownerId: OWNER, status})
    const events = recordPosthog(e2e)
    const before = await snapshot(e2e)

    await e2e.send(chatMember('supergroup', {viaJoinRequest: true}))

    expect(events).toEqual([])
    expectWorldUnchanged(before, await snapshot(e2e))
    expect(e2e.tg.calls).toEqual([])
    expectNoErrors(e2e.logs)
  })
}

test('a join in a chat the bot does not know is not recorded', async () => {
  const events = recordPosthog(e2e)
  const before = await snapshot(e2e)

  await e2e.send(chatMember('supergroup', {viaJoinRequest: true}))

  expect(events).toEqual([])
  expectWorldUnchanged(before, await snapshot(e2e))
  expectNoErrors(e2e.logs)
})

test('status changes that are not a join are not recorded', async () => {
  await activeChat()
  const events = recordPosthog(e2e)

  for (const [old, next] of [
    ['member', 'muted'],
    ['muted', 'member'],
    ['member', 'administrator'],
    ['administrator', 'member'],
    ['member', 'left'],
    ['member', 'kicked'],
  ] as const) {
    await e2e.send(chatMember('supergroup', {actor: {id: ADMIN_ID}, old, next}))
  }

  expect(events).toEqual([])
  expectNoErrors(e2e.logs)
})

test('another bot joining the chat is not recorded as a member join', async () => {
  await activeChat()
  const events = recordPosthog(e2e)

  await e2e.send(chatMember('supergroup', {actor: {id: ADMIN_ID}, user: {id: 4242, is_bot: true}}))

  expect(events).toEqual([])
})

test('the updates the bot handled before chat_member still work', async () => {
  await activeChat()
  await e2e.send(chatMember('supergroup', {viaJoinRequest: true}))

  await e2e.send(chatJoinRequest('supergroup'))
  expect(JSON.stringify(e2e.tg.last('sendRichMessage'))).toMatch(/Choose how you want to pay/)

  await e2e.send(privateCommand('/wallet'))
  expect(e2e.tg.of('sendMessage').length + e2e.tg.of('sendRichMessage').length).toBeGreaterThan(1)

  await e2e.send(myChatMember('supergroup', true))
  expectNoErrors(e2e.logs)
})

test('setWebhook asks Telegram for chat_member and keeps every update the bot handles', async () => {
  await setWebhook(e2e.container.bot, 'https://test.local', 'hook-secret')

  const call = e2e.tg.last('setWebhook')
  expect(call?.secret_token).toBe('hook-secret')
  const allowed = call?.allowed_updates as string[]
  expect(allowed).toContain('chat_member')
  for (const type of [
    'message',
    'edited_message',
    'callback_query',
    'my_chat_member',
    'chat_join_request',
  ]) {
    expect(allowed).toContain(type)
  }
  expect(allowed).not.toContain('message_reaction')
  expect(allowed).not.toContain('message_reaction_count')
})
