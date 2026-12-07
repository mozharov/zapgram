import {describe, expect, mock, test} from 'bun:test'
import type {Bot, Context} from 'grammy'
import {API_CONSTANTS} from 'grammy'
import {setWebhook, WEBHOOK_ALLOWED_UPDATES} from './webhook.js'

function fakeBot() {
  const setWebhookCall = mock(async (_url: string, _other?: Record<string, unknown>) => true)
  return {bot: {api: {setWebhook: setWebhookCall}} as unknown as Bot<Context>, setWebhookCall}
}

describe('setWebhook', () => {
  test('sends the secret token and an explicit allowed_updates list', async () => {
    const {bot, setWebhookCall} = fakeBot()

    await setWebhook(bot, 'https://zap.example', 'hook-secret')

    expect(setWebhookCall).toHaveBeenCalledTimes(1)
    const [url, other] = setWebhookCall.mock.calls[0] ?? []
    expect(url).toBe('https://zap.example/bot')
    expect(other?.secret_token).toBe('hook-secret')
    expect(other?.allowed_updates).toEqual([...WEBHOOK_ALLOWED_UPDATES])
  })

  test('adds chat_member without dropping any update Telegram sends by default', () => {
    expect(WEBHOOK_ALLOWED_UPDATES).toContain('chat_member')
    // Everything Telegram delivered before an explicit list existed must still arrive.
    for (const type of API_CONSTANTS.DEFAULT_UPDATE_TYPES) {
      expect(WEBHOOK_ALLOWED_UPDATES).toContain(type)
    }
    expect(WEBHOOK_ALLOWED_UPDATES).toHaveLength(API_CONSTANTS.DEFAULT_UPDATE_TYPES.length + 1)
  })

  test('is exactly the Bot API default set plus chat_member', () => {
    // Pinned by hand so a grammY upgrade that changes the defaults shows up in review.
    const actual: string[] = [...WEBHOOK_ALLOWED_UPDATES]
    expect(actual.sort()).toEqual(
      [
        'message',
        'edited_message',
        'channel_post',
        'edited_channel_post',
        'business_connection',
        'business_message',
        'edited_business_message',
        'deleted_business_messages',
        'guest_message',
        'inline_query',
        'chosen_inline_result',
        'callback_query',
        'shipping_query',
        'pre_checkout_query',
        'purchased_paid_media',
        'poll',
        'poll_answer',
        'my_chat_member',
        'managed_bot',
        'chat_join_request',
        'chat_boost',
        'removed_chat_boost',
        'subscription',
        'chat_member',
      ].sort(),
    )
  })

  test('keeps the update types the bot handles today', () => {
    for (const type of [
      'message',
      'edited_message',
      'channel_post',
      'edited_channel_post',
      'callback_query',
      'my_chat_member',
      'chat_join_request',
      'pre_checkout_query',
      'inline_query',
      'poll',
      'poll_answer',
    ]) {
      expect(WEBHOOK_ALLOWED_UPDATES).toContain(type as never)
    }
  })

  test('does not subscribe to the noisy reaction updates', () => {
    expect(WEBHOOK_ALLOWED_UPDATES).not.toContain('message_reaction' as never)
    expect(WEBHOOK_ALLOWED_UPDATES).not.toContain('message_reaction_count' as never)
  })
})
