import {expect, test} from 'bun:test'
import {createTipInFlight} from './in-flight.js'

test('a sender with a tip in flight cannot start another until the first is released', () => {
  const guard = createTipInFlight()

  const first = guard.tryAcquire(1)
  expect(first).not.toBeNull()
  expect(guard.tryAcquire(1)).toBeNull()

  first?.()
  expect(guard.tryAcquire(1)).not.toBeNull()
})

test('other senders are not blocked', () => {
  const guard = createTipInFlight()

  expect(guard.tryAcquire(1)).not.toBeNull()
  expect(guard.tryAcquire(2)).not.toBeNull()
})

test('releasing twice does not free a later tip of the same sender', () => {
  const guard = createTipInFlight()
  const first = guard.tryAcquire(1)
  first?.()
  const second = guard.tryAcquire(1)

  first?.()

  expect(second).not.toBeNull()
  expect(guard.tryAcquire(1)).toBeNull()
})
