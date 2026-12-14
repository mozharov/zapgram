import {expect, mock, test} from 'bun:test'
import {startEphemeralHint} from './progress-hint.js'

function fakeContext(opts: {reply?: () => Promise<unknown>; from?: {id: number}} = {}) {
  const deleteEphemeralMessage = mock(() => Promise.resolve(true as const))
  const deleteMessage = mock(() => Promise.resolve(true as const))
  const reply = mock(
    opts.reply ??
      (() => Promise.resolve({chat: {id: -100}, ephemeral_message_id: 9, message_id: 0})),
  )
  const ctx = {
    from: opts.from ?? {id: 42, is_bot: false},
    msg: {},
    reply,
    api: {deleteEphemeralMessage, deleteMessage},
    log: {debug: mock(() => undefined)},
  }
  return {ctx: ctx as never, reply, deleteEphemeralMessage, deleteMessage}
}

test('a command that finishes before the delay never shows the hint', async () => {
  const {ctx, reply} = fakeContext()

  const stop = startEphemeralHint(ctx, 'sending', {delayMs: 30, retryDeleteMs: 10_000})
  stop()
  await Bun.sleep(60)

  expect(reply).not.toHaveBeenCalled()
})

test('a slow command shows the hint only to its sender and removes it when done', async () => {
  const {ctx, reply, deleteEphemeralMessage} = fakeContext()

  const stop = startEphemeralHint(ctx, 'sending', {delayMs: 10, retryDeleteMs: 10_000})
  await Bun.sleep(40)
  expect(reply).toHaveBeenCalledWith('sending', {receiver_user_id: 42})
  expect(deleteEphemeralMessage).not.toHaveBeenCalled()

  stop()
  expect(deleteEphemeralMessage).toHaveBeenCalledWith(-100, 42, 9)
})

test('a hint still being sent when the command finishes is removed once it lands', async () => {
  let land: (value: unknown) => void = () => undefined
  const {ctx, deleteEphemeralMessage} = fakeContext({
    reply: () => new Promise(resolve => (land = resolve)),
  })

  const stop = startEphemeralHint(ctx, 'sending', {delayMs: 5, retryDeleteMs: 10_000})
  await Bun.sleep(30)
  stop()
  expect(deleteEphemeralMessage).not.toHaveBeenCalled()
  land({chat: {id: -100}, ephemeral_message_id: 9, message_id: 0})
  await Bun.sleep(10)
  // A second stop (the tip stops its hint on two paths) must not delete it again.
  stop()
  await Bun.sleep(10)

  expect(deleteEphemeralMessage).toHaveBeenCalledTimes(1)
  expect(deleteEphemeralMessage).toHaveBeenCalledWith(-100, 42, 9)
})

test('a refused hint is swallowed and leaves nothing to remove', async () => {
  const {ctx, deleteEphemeralMessage} = fakeContext({reply: () => Promise.reject(new Error('no'))})

  const stop = startEphemeralHint(ctx, 'sending', {delayMs: 5, retryDeleteMs: 10_000})
  await Bun.sleep(30)
  stop()

  expect(deleteEphemeralMessage).not.toHaveBeenCalled()
})

test('an ephemeral hint is deleted again after the retry delay', async () => {
  const {ctx, deleteEphemeralMessage} = fakeContext()

  const stop = startEphemeralHint(ctx, 'sending', {delayMs: 5, retryDeleteMs: 20})
  await Bun.sleep(30)
  stop()
  expect(deleteEphemeralMessage).toHaveBeenCalledTimes(1)
  await Bun.sleep(40)

  expect(deleteEphemeralMessage).toHaveBeenCalledTimes(2)
})

test('a hint Telegram sent as an ordinary message is deleted as one', async () => {
  const {ctx, deleteEphemeralMessage, deleteMessage} = fakeContext({
    reply: () => Promise.resolve({chat: {id: -100}, message_id: 77}),
  })

  const stop = startEphemeralHint(ctx, 'sending', {delayMs: 5, retryDeleteMs: 10_000})
  await Bun.sleep(30)
  stop()

  expect(deleteMessage).toHaveBeenCalledWith(-100, 77)
  expect(deleteEphemeralMessage).not.toHaveBeenCalled()
})
