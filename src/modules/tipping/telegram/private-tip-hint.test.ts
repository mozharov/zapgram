import {describe, expect, test} from 'bun:test'
import {translate} from '@telegram/i18n/i18n.js'
import {capturePrivateTipHint, TIP_IN_PRIVATE_HINT_SHOWN_EVENT} from './private-tip-hint.js'

describe('private tip hint', () => {
  test('captures the display event with no message text or PII properties', () => {
    const captures: unknown[] = []
    capturePrivateTipHint({warn: () => {}}, {
      capture: (payload: unknown) => captures.push(payload),
    } as never)
    expect(TIP_IN_PRIVATE_HINT_SHOWN_EVENT).toBe('tip_in_private_hint_shown')
    expect(captures).toEqual([
      {event: 'tip_in_private_hint_shown', properties: {}, groups: undefined},
    ])
  })

  test('a capture failure is contained and logs only its error name', () => {
    const warnings: unknown[] = []
    capturePrivateTipHint({warn: (bindings, message) => warnings.push({bindings, message})}, {
      capture: () => {
        throw new Error('private message content')
      },
    } as never)
    expect(warnings).toEqual([
      {bindings: {errorName: 'Error'}, message: 'tip_in_private_hint_shown capture failed'},
    ])
  })

  for (const [language, text] of [
    [
      'ru',
      'Чаевые дарят в группе: ответь на сообщение командой /tip или /tip 21. Добавь бота в группу, чтобы начать.',
    ],
    [
      'en',
      'Send tips in a group: reply to a message with /tip or /tip 21. Add the bot to a group to get started.',
    ],
  ] as const) {
    test(`resolves the group reply instructions in ${language}`, () => {
      expect(translate('dm-tip-hint', language)).toBe(text)
      expect(translate('button.add-to-group', language)).not.toBe('button.add-to-group')
      expect(translate('button.back', language)).not.toBe('button.back')
    })
  }
})
