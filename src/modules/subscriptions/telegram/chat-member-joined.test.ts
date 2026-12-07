import {describe, expect, test} from 'bun:test'
import type {ChatMember, ChatMemberUpdated, User} from 'grammy/types'
import {chatMemberJoinedProperties, isChatMemberJoin} from './chat-member-joined.js'

const BOT_ID = 1
const ADMIN_ID = 500
const MEMBER_ID = 900

const bot: User = {id: BOT_ID, is_bot: true, first_name: 'ZapGram', username: 'zap_gram_bot'}
const admin: User = {id: ADMIN_ID, is_bot: false, first_name: 'Admin', username: 'chat_admin'}
const person: User = {id: MEMBER_ID, is_bot: false, first_name: 'Alice', username: 'alice'}

function state(status: string, extra: Record<string, unknown> = {}): ChatMember {
  return {status, user: person, ...extra} as unknown as ChatMember
}

function update(overrides: Partial<ChatMemberUpdated> = {}): ChatMemberUpdated {
  return {
    chat: {id: -1001, type: 'supergroup', title: 'Secret Club'},
    from: bot,
    date: 1,
    old_chat_member: state('left'),
    new_chat_member: state('member'),
    ...overrides,
  }
}

describe('isChatMemberJoin', () => {
  test.each(['left', 'kicked'])('%s → member is a join', old => {
    expect(isChatMemberJoin(update({old_chat_member: state(old)}))).toBe(true)
  })

  test('restricted outside the chat → member is a join', () => {
    expect(
      isChatMemberJoin(update({old_chat_member: state('restricted', {is_member: false})})),
    ).toBe(true)
  })

  test('joining straight into restricted or administrator counts', () => {
    expect(
      isChatMemberJoin(update({new_chat_member: state('restricted', {is_member: true})})),
    ).toBe(true)
    expect(isChatMemberJoin(update({new_chat_member: state('administrator')}))).toBe(true)
  })

  test('mute, unmute, promote and demote are not joins', () => {
    const muted = state('restricted', {is_member: true})
    expect(
      isChatMemberJoin(update({old_chat_member: state('member'), new_chat_member: muted})),
    ).toBe(false)
    expect(
      isChatMemberJoin(update({old_chat_member: muted, new_chat_member: state('member')})),
    ).toBe(false)
    expect(
      isChatMemberJoin(
        update({old_chat_member: state('member'), new_chat_member: state('administrator')}),
      ),
    ).toBe(false)
    expect(
      isChatMemberJoin(
        update({old_chat_member: state('administrator'), new_chat_member: state('member')}),
      ),
    ).toBe(false)
  })

  test('leaving, kicking and banning are not joins', () => {
    for (const next of ['left', 'kicked']) {
      expect(
        isChatMemberJoin(update({old_chat_member: state('member'), new_chat_member: state(next)})),
      ).toBe(false)
    }
    expect(
      isChatMemberJoin(update({old_chat_member: state('left'), new_chat_member: state('kicked')})),
    ).toBe(false)
  })
})

describe('chatMemberJoinedProperties', () => {
  const deps = {botId: BOT_ID, paidThroughBot: true}

  test('the bot approving after payment reads as "bot"', () => {
    expect(chatMemberJoinedProperties(update({via_join_request: true}), deps)).toEqual({
      chat_id: -1001,
      chat_type: 'supergroup',
      from: 'bot',
      via_join_request: true,
      new_status: 'member',
      paid_through_bot: true,
    })
  })

  test('an admin approving carries the admin id and the unpaid flag', () => {
    const props = chatMemberJoinedProperties(update({from: admin, via_join_request: true}), {
      botId: BOT_ID,
      paidThroughBot: false,
    })
    expect(props.from).toBe(ADMIN_ID)
    expect(props.via_join_request).toBe(true)
    expect(props.paid_through_bot).toBe(false)
  })

  test('via_join_request defaults to false', () => {
    expect(chatMemberJoinedProperties(update(), deps).via_join_request).toBe(false)
  })

  test('an invite link contributes its name and creator id, never its URL', () => {
    const props = chatMemberJoinedProperties(
      update({
        from: person,
        invite_link: {
          invite_link: 'https://t.me/+supersecret',
          creator: admin,
          creates_join_request: false,
          is_primary: false,
          is_revoked: false,
          name: 'Podcast listeners',
        },
      }),
      deps,
    )
    expect(props.invite_link_name).toBe('Podcast listeners')
    expect(props.invite_link_creator_id).toBe(ADMIN_ID)
    expect(JSON.stringify(props)).not.toContain('supersecret')
    expect(JSON.stringify(props)).not.toContain('t.me')
  })

  test('an unnamed invite link still reports its creator', () => {
    const props = chatMemberJoinedProperties(
      update({
        invite_link: {
          invite_link: 'https://t.me/+x',
          creator: admin,
          creates_join_request: false,
          is_primary: false,
          is_revoked: false,
        },
      }),
      deps,
    )
    expect(props).not.toHaveProperty('invite_link_name')
    expect(props.invite_link_creator_id).toBe(ADMIN_ID)
  })

  test('carries no names, usernames or chat title', () => {
    const props = chatMemberJoinedProperties(
      update({
        from: admin,
        invite_link: {
          invite_link: 'https://t.me/+x',
          creator: admin,
          creates_join_request: false,
          is_primary: false,
          is_revoked: false,
        },
      }),
      deps,
    )
    const serialized = JSON.stringify(props)
    for (const secret of ['Alice', 'alice', 'Admin', 'chat_admin', 'Secret Club', 'zap_gram_bot']) {
      expect(serialized).not.toContain(secret)
    }
    expect(Object.keys(props).some(key => key.startsWith('$'))).toBe(false)
  })

  test('another bot, including Group Anonymous Bot, keeps its Telegram id', () => {
    const otherBot: User = {id: 700, is_bot: true, first_name: 'Other', username: 'other_bot'}
    const anonymousAdmin: User = {
      id: 1087968824,
      is_bot: true,
      first_name: 'Group',
      username: 'GroupAnonymousBot',
    }
    expect(
      chatMemberJoinedProperties(update({from: otherBot, via_join_request: true}), {
        botId: BOT_ID,
        paidThroughBot: false,
      }).from,
    ).toBe(700)
    expect(
      chatMemberJoinedProperties(update({from: anonymousAdmin, via_join_request: true}), {
        botId: BOT_ID,
        paidThroughBot: false,
      }).from,
    ).toBe(1087968824)
  })

  test('an invite link that requires approval counts as a join request', () => {
    const props = chatMemberJoinedProperties(
      update({
        from: admin,
        invite_link: {
          invite_link: 'https://t.me/+x',
          creator: admin,
          creates_join_request: true,
          is_primary: false,
          is_revoked: false,
          name: 'Waitlist',
        },
      }),
      {botId: BOT_ID, paidThroughBot: false},
    )
    expect(props.via_join_request).toBe(true)
    expect(props.from).toBe(ADMIN_ID)
  })
})
